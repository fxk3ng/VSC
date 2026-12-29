// MediaControl and NowPlaying by MPRIS: the interface on the session bus that players and
// browsers on Linux have for the media keys and the controls of the desktop. One for all, and
// for each app by itself, so nothing has to be allowed or set up.
#include "DesktopApps.h"
#include "MediaControl.h"
#include "NowPlaying.h"

#include <algorithm>
#include <chrono>
#include <condition_variable>
#include <cstring>
#include <fstream>
#include <mutex>
#include <sstream>
#include <thread>
#include <unistd.h>
#include <vector>

#include <gio/gio.h>

namespace
{
    using Clock = std::chrono::steady_clock;
    constexpr const char* path = "/org/mpris/MediaPlayer2";
    constexpr const char* player = "org.mpris.MediaPlayer2.Player";
    constexpr const char* prefix = "org.mpris.MediaPlayer2.";

    struct Player
    {
        std::string bus, owner;                               // its name on the bus, and the connection behind it
        desktopapps::App app;
        bool controls = false;
        NowPlaying::Track track;
    };

    GVariant* call (GDBusConnection* c, const std::string& to, const char* where, const char* interface, const char* method, GVariant* args, const char* type)
    {
        return g_dbus_connection_call_sync (c, to.c_str(), where, interface, method, args, type != nullptr ? G_VARIANT_TYPE (type) : nullptr,
                                            G_DBUS_CALL_FLAGS_NO_AUTO_START, 500, nullptr, nullptr);
    }
    GVariant* properties (GDBusConnection* c, const std::string& to, const char* interface)
    {
        auto* r = call (c, to, path, "org.freedesktop.DBus.Properties", "GetAll", g_variant_new ("(s)", interface), "(a{sv})");
        if (r == nullptr) return nullptr;
        auto* d = g_variant_get_child_value (r, 0);
        g_variant_unref (r);
        return d;
    }

    // Players do not all keep to the types, so each kind of number will do.
    double number (GVariant* d, const char* key)
    {
        auto* v = d != nullptr ? g_variant_lookup_value (d, key, nullptr) : nullptr;
        if (v == nullptr) return 0;
        double x = 0;
        if (g_variant_is_of_type (v, G_VARIANT_TYPE_INT64))       x = (double) g_variant_get_int64 (v);
        else if (g_variant_is_of_type (v, G_VARIANT_TYPE_UINT64)) x = (double) g_variant_get_uint64 (v);
        else if (g_variant_is_of_type (v, G_VARIANT_TYPE_INT32))  x = g_variant_get_int32 (v);
        else if (g_variant_is_of_type (v, G_VARIANT_TYPE_DOUBLE)) x = g_variant_get_double (v);
        g_variant_unref (v);
        return x;
    }
    std::string text (GVariant* d, const char* key)
    {
        auto* v = d != nullptr ? g_variant_lookup_value (d, key, nullptr) : nullptr;
        if (v == nullptr) return {};
        std::string s;
        if (g_variant_is_of_type (v, G_VARIANT_TYPE_STRING) || g_variant_is_of_type (v, G_VARIANT_TYPE_OBJECT_PATH)) s = g_variant_get_string (v, nullptr);
        else if (g_variant_is_of_type (v, G_VARIANT_TYPE_STRING_ARRAY))
        {
            gsize n = 0;
            auto** list = g_variant_get_strv (v, &n);
            for (gsize i = 0; i < n; ++i) s += (i > 0 ? ", " : "") + std::string (list[i]);
            g_free (list);
        }
        g_variant_unref (v);
        return s;
    }
    bool yes (GVariant* d, const char* key)
    {
        gboolean b = FALSE;
        return d != nullptr && g_variant_lookup (d, key, "b", &b) && b;
    }

    // A cover that the player has put into a file. Only pictures are taken from there.
    void readArt (NowPlaying::Track& t)
    {
        if (t.artUrl.rfind ("file://", 0) != 0) { if (t.artUrl.rfind ("http", 0) != 0) t.artUrl.clear(); return; }
        char* name = g_filename_from_uri (t.artUrl.c_str(), nullptr, nullptr);
        t.artUrl.clear();
        if (name == nullptr) return;
        std::ifstream f (name, std::ios::binary);
        g_free (name);
        std::string data (8000001, '\0');
        f.read (data.data(), (std::streamsize) data.size());
        data.resize ((size_t) f.gcount());
        if (data.size() > 8000000) return;
        auto begins = [&data] (const char* s, size_t n, size_t at = 0) { return data.size() > at + n && std::memcmp (data.data() + at, s, n) == 0; };
        if (begins ("\x89PNG", 4)) t.artMime = "image/png";
        else if (begins ("\xff\xd8\xff", 3)) t.artMime = "image/jpeg";
        else if (begins ("RIFF", 4) && begins ("WEBP", 4, 8)) t.artMime = "image/webp";
        else return;
        t.artBytes = std::move (data);
    }

    // Asks the players once a second for as long as somebody wants to know.
    class Players
    {
    public:
        ~Players()
        {
            { const std::lock_guard<std::mutex> lk (mtx); quit = true; }
            cv.notify_all();
            if (thread.joinable()) thread.join();
        }

        using List = std::shared_ptr<const std::vector<Player>>;          // shared, because of the covers in it
        List get()
        {
            const std::lock_guard<std::mutex> lk (mtx);
            askedAt = Clock::now();
            if (! thread.joinable()) thread = std::thread ([this] { run(); });
            else cv.notify_all();
            return players;
        }

        bool send (const std::string& app, const char* method)
        {
            std::string to;
            const auto now = get();
            for (auto& p : *now) if (p.app.id == app && p.controls && (to.empty() || p.track.playing)) to = p.bus;
            auto* c = to.empty() ? nullptr : g_bus_get_sync (G_BUS_TYPE_SESSION, nullptr, nullptr);
            if (c == nullptr) return false;
            g_dbus_connection_call (c, to.c_str(), path, player, method, nullptr, nullptr, G_DBUS_CALL_FLAGS_NO_AUTO_START, 3000, nullptr, nullptr, nullptr);
            g_dbus_connection_flush_sync (c, nullptr, nullptr);
            g_object_unref (c);
            return true;
        }

    private:
        void run()
        {
            auto* c = g_bus_get_sync (G_BUS_TYPE_SESSION, nullptr, nullptr);
            for (std::unique_lock<std::mutex> lk (mtx); ! quit;)
            {
                if (c == nullptr || Clock::now() - askedAt > std::chrono::seconds (5)) { cv.wait_for (lk, std::chrono::seconds (60)); if (c == nullptr) continue; }
                if (quit) break;
                auto before = players;
                lk.unlock();
                auto now = std::make_shared<const std::vector<Player>> (ask (c, *before));
                lk.lock();
                players = std::move (now);
                cv.wait_for (lk, std::chrono::seconds (1), [this] { return quit; });
            }
            if (c != nullptr) g_object_unref (c);
        }

        static std::vector<Player> ask (GDBusConnection* c, const std::vector<Player>& before)
        {
            constexpr const char* bus = "org.freedesktop.DBus";
            std::vector<Player> list;
            auto* names = call (c, bus, "/org/freedesktop/DBus", bus, "ListNames", nullptr, "(as)");
            if (names == nullptr) return list;
            GVariantIter* it = nullptr;
            const char* name = nullptr;
            g_variant_get (names, "(as)", &it);
            while (g_variant_iter_loop (it, "&s", &name))
            {
                if (std::strncmp (name, prefix, std::strlen (prefix)) != 0 || std::strcmp (name + std::strlen (prefix), "playerctld") == 0) continue;     // that one only repeats another
                Player p;
                p.bus = name;
                if (auto* o = call (c, bus, "/org/freedesktop/DBus", bus, "GetNameOwner", g_variant_new ("(s)", name), "(s)"))
                    { const char* s = nullptr; g_variant_get (o, "(&s)", &s); p.owner = s; g_variant_unref (o); }
                const auto old = std::find_if (before.begin(), before.end(), [&p] (auto& b) { return b.bus == p.bus && b.owner == p.owner; });
                p.app = old != before.end() ? old->app : who (c, p.bus);
                auto* d = properties (c, p.bus, player);
                if (d == nullptr) continue;
                p.controls = yes (d, "CanControl");
                auto& t = p.track;
                t.playing = text (d, "PlaybackStatus") == "Playing";
                t.positionSec = number (d, "Position") * 1e-6;
                if (auto* m = g_variant_lookup_value (d, "Metadata", G_VARIANT_TYPE_VARDICT))
                {
                    t.title = text (m, "xesam:title"); t.artist = text (m, "xesam:artist"); t.album = text (m, "xesam:album");
                    t.durationSec = number (m, "mpris:length") * 1e-6;
                    t.artUrl = text (m, "mpris:artUrl");
                    t.trackId = text (m, "mpris:trackid") + '\n' + t.title + '\n' + t.artist + '\n' + t.artUrl;
                    t.valid = ! t.title.empty();
                    if (old != before.end() && old->track.trackId == t.trackId) { t.artUrl = old->track.artUrl; t.artBytes = old->track.artBytes; t.artMime = old->track.artMime; }
                    else readArt (t);
                    g_variant_unref (m);
                }
                g_variant_unref (d);
                list.push_back (std::move (p));
            }
            g_variant_iter_free (it);
            g_variant_unref (names);
            return list;
        }

        // The same app as in the mixer: by its desktop file, else by its program.
        static desktopapps::App who (GDBusConnection* c, const std::string& name)
        {
            std::map<std::string, std::string> props;
            if (auto* d = properties (c, name, "org.mpris.MediaPlayer2"))
            {
                if (auto e = text (d, "DesktopEntry"); ! e.empty()) props["application.id"] = e.substr (e.find_last_of ('/') + 1);
                props["application.name"] = text (d, "Identity");
                g_variant_unref (d);
            }
            if (auto* r = call (c, "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "GetConnectionUnixProcessID", g_variant_new ("(s)", name.c_str()), "(u)"))
            {
                guint32 pid = 0;
                g_variant_get (r, "(u)", &pid);
                g_variant_unref (r);
                char program[4096];
                const auto n = ::readlink (("/proc/" + std::to_string (pid) + "/exe").c_str(), program, sizeof (program) - 1);
                if (n > 0) props["application.process.binary"] = std::string (program, (size_t) n);
            }
            return desktopapps::identify (props);
        }

        std::mutex mtx;
        std::condition_variable cv;
        std::thread thread;
        List players = std::make_shared<const std::vector<Player>>();
        Clock::time_point askedAt;
        bool quit = false;
    };
    Players& all() { static Players p; return p; }

    bool isBrowser (const std::string& id)
    {
        for (auto* b : { "google-chrome", "chromium", "brave-browser", "microsoft-edge", "vivaldi-stable", "opera", "firefox" }) if (id == b) return true;
        return false;
    }
}

MediaControl::Capability MediaControl::capabilityFor (const std::string& id)
{
    // A browser reports the tab that plays, and that does not always have a next one.
    const auto now = all().get();
    for (auto& p : *now) if (p.app.id == id && p.controls) return isBrowser (id) ? Capability::PlayPause : Capability::Script;
    return isBrowser (id) ? Capability::BrowserExtension : Capability::None;
}

bool MediaControl::send (const std::string& id, const std::string& command)
{
    const char* method = command == "playpause" ? "PlayPause" : command == "next" ? "Next" : command == "prev" ? "Previous" : nullptr;
    return method != nullptr && all().send (id, method);
}

bool MediaControl::accessibilityTrusted() { return true; }
void MediaControl::requestAccessibility() {}

// What a browser plays is shown with its tabs.
bool NowPlaying::supports (const std::string& id) { return ! isBrowser (id); }

NowPlaying::Track NowPlaying::get (const std::string& id)
{
    const auto now = all().get();
    const Player* best = nullptr;
    for (auto& p : *now) if (p.app.id == id && p.track.valid && (best == nullptr || p.track.playing)) best = &p;
    return best != nullptr ? best->track : Track();
}
