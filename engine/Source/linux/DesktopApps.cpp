#include "DesktopApps.h"
#include "BrowserSetup.h"

#include <algorithm>
#include <fstream>
#include <memory>
#include <mutex>
#include <optional>
#include <set>
#include <sstream>
#include <vector>

#include <gio/gio.h>
#include <gio/gdesktopappinfo.h>

namespace
{
    template <typename T> struct Unref { void operator() (T* o) const { if (o != nullptr) g_object_unref (o); } };
    using Info = std::unique_ptr<GDesktopAppInfo, Unref<GDesktopAppInfo>>;

    std::string text (const char* s) { return s != nullptr ? s : ""; }
    std::string lower (std::string s) { for (auto& c : s) c = (char) g_ascii_tolower (c); return s; }
    std::string baseName (const std::string& path) { return path.substr (path.find_last_of ('/') + 1); }
    bool ends (const std::string& s, const std::string& e) { return s.size() >= e.size() && s.compare (s.size() - e.size(), e.size(), e) == 0; }

    // The desktop files of the browsers: of the distribution, from the maker, Flatpak, Snap.
    struct Known { std::string id; std::vector<std::string> files, programs; };
    const std::vector<Known>& browserFiles()
    {
        static const std::vector<Known> list {
            { "google-chrome",   { "google-chrome", "com.google.Chrome" }, { "chrome", "google-chrome", "google-chrome-stable" } },
            { "chromium",        { "chromium", "chromium-browser", "org.chromium.Chromium", "chromium_chromium" }, { "chromium", "chromium-browser" } },
            { "brave-browser",   { "brave-browser", "com.brave.Browser", "brave_brave" }, { "brave", "brave-browser" } },
            { "microsoft-edge",  { "microsoft-edge", "com.microsoft.Edge" }, { "msedge", "microsoft-edge" } },
            { "vivaldi-stable",  { "vivaldi-stable", "com.vivaldi.Vivaldi", "vivaldi_vivaldi-stable" }, { "vivaldi-bin", "vivaldi" } },
            { "opera",           { "opera", "com.opera.Opera", "opera_opera" }, { "opera" } },
            { "firefox",         { "firefox", "org.mozilla.firefox", "firefox_firefox", "firefox-esr", "firefox-developer-edition", "firefox-nightly" }, { "firefox", "firefox-bin", "firefox-esr" } } };
        return list;
    }

    Info open (const std::string& id)
    {
        if (id.empty() || id.find ('/') != std::string::npos) return {};
        return Info (g_desktop_app_info_new ((id + ".desktop").c_str()));
    }
    Info openBrowser (const std::string& id)
    {
        for (auto& b : browserFiles()) if (b.id == id) for (auto& f : b.files) if (auto i = open (f)) return i;
        return {};
    }

    // By the program that it starts, if its name does not tell.
    Info search (const std::string& program, const std::string& name)
    {
        static const std::set<std::string> anything { "", "sh", "bash", "env", "flatpak", "snap" };
        Info byProgram, byName;
        auto* all = g_app_info_get_all();
        for (auto* l = all; l != nullptr; l = l->next)
        {
            auto* i = G_DESKTOP_APP_INFO (l->data);
            if (! g_app_info_should_show (G_APP_INFO (i))) continue;
            const auto starts = baseName (text (g_app_info_get_executable (G_APP_INFO (i))));
            const auto window = lower (text (g_desktop_app_info_get_startup_wm_class (i)));
            if (! byProgram && anything.count (program) == 0 && (starts == program || (! window.empty() && window == lower (program)))) byProgram.reset (G_DESKTOP_APP_INFO (g_object_ref (i)));
            if (! byName && ! name.empty() && lower (text (g_app_info_get_name (G_APP_INFO (i)))) == lower (name)) byName.reset (G_DESKTOP_APP_INFO (g_object_ref (i)));
        }
        g_list_free_full (all, g_object_unref);
        return byProgram ? std::move (byProgram) : std::move (byName);
    }

    std::string readPicture (const std::string& path)
    {
        std::ifstream f (path, std::ios::binary);
        std::ostringstream s;
        if (! f || ! (s << f.rdbuf()) || s.str().size() > 2000000) return {};
        const auto data = s.str();
        const bool png = data.compare (0, 4, "\x89PNG") == 0, svg = data.compare (0, 1024, "") != 0 && data.substr (0, 2048).find ("<svg") != std::string::npos;
        return png || svg ? data : std::string();
    }

    std::string iconOf (GDesktopAppInfo* info)
    {
        auto* icon = g_app_info_get_icon (G_APP_INFO (info));
        if (icon == nullptr) return {};
        std::vector<std::string> names;
        if (G_IS_FILE_ICON (icon))
        {
            char* path = g_file_get_path (g_file_icon_get_file (G_FILE_ICON (icon)));
            const auto p = text (path);
            g_free (path);
            return readPicture (p);
        }
        if (G_IS_THEMED_ICON (icon))
            for (auto* n = g_themed_icon_get_names (G_THEMED_ICON (icon)); n != nullptr && *n != nullptr; ++n) names.push_back (*n);

        std::vector<std::string> roots { text (g_get_user_data_dir()) };
        for (auto* d = g_get_system_data_dirs(); d != nullptr && *d != nullptr; ++d) roots.push_back (*d);
        roots.push_back (text (g_get_user_data_dir()) + "/flatpak/exports/share");
        roots.push_back ("/var/lib/flatpak/exports/share");
        for (auto& name : names)
        {
            if (name.empty()) continue;
            if (name.front() == '/') { if (auto p = readPicture (name); ! p.empty()) return p; continue; }
            for (auto* size : { "128x128", "256x256", "96x96", "64x64", "scalable", "48x48", "512x512", "32x32" })          // shown small, but on sharp screens, too
                for (auto& r : roots)
                    if (auto p = readPicture (r + "/icons/hicolor/" + size + "/apps/" + name + (std::string (size) == "scalable" ? ".svg" : ".png")); ! p.empty()) return p;
            for (auto& r : roots)
                for (auto* e : { ".png", ".svg" })
                    if (auto p = readPicture (r + "/pixmaps/" + name + e); ! p.empty()) return p;
        }
        return {};
    }

    std::string browserId (const std::string& program, const std::string& name, const std::vector<std::string>& ids)
    {
        for (auto& b : browserFiles())
            for (auto& i : ids)
                if (std::find (b.files.begin(), b.files.end(), i) != b.files.end()) return b.id;
        const auto n = lower (name), p = lower (program);
        // Chromium itself, and many an app that is made with it, call their program or themselves so.
        if (p == "chrome") return n.find ("chromium") != std::string::npos ? "chromium" : "google-chrome";
        for (auto& b : browserFiles())
            if (std::find (b.programs.begin(), b.programs.end(), p) != b.programs.end()) return b.id;
        if (n == "firefox" || n == "firefox nightly" || n == "firefox developer edition") return "firefox";
        return {};
    }

    // What runs an app is not the app. Some have an entry of their own, and then every player
    // that is written in Python would be "Python".
    bool runsOthers (const std::string& program)
    {
        static const std::set<std::string> list { "python", "gjs", "java", "node", "electron", "perl", "ruby", "mono" };
        return program.rfind ("wine", 0) == 0 || list.count (program.substr (0, program.find_last_not_of ("0123456789.") + 1)) > 0;       // "python3.12" as well
    }

    desktopapps::App find (const std::map<std::string, std::string>& props)
    {
        auto get = [&props] (const char* key) { const auto i = props.find (key); return i != props.end() ? i->second : std::string(); };
        desktopapps::App a;
        const auto role = lower (get ("media.role"));
        if (role == "event" || role == "notification") { a.id = "system-sounds"; a.name = "System sounds"; return a; }

        auto program = baseName (get ("application.process.binary"));
        if (runsOthers (lower (program))) program.clear();
        auto name = get ("application.name");
        std::vector<std::string> ids;
        for (auto* key : { "pipewire.access.portal.app_id", "application.id", "application.icon-name", "application.icon_name" })
            if (auto i = get (key); ! i.empty()) ids.push_back (ends (i, ".desktop") ? i.substr (0, i.size() - 8) : i);

        Info info;
        a.id = browserId (program, name, ids);
        a.isBrowser = ! a.id.empty();
        if (a.isBrowser) info = openBrowser (a.id);
        else
        {
            for (auto& i : ids) if (! info) info = open (i);
            if (! info && ! program.empty()) info = open (program);
            if (! info) info = open (lower (name));
            if (! info) info = search (program, name);
            if (info) { a.id = text (g_app_info_get_id (G_APP_INFO (info.get()))); if (ends (a.id, ".desktop")) a.id.resize (a.id.size() - 8); }
        }
        if (info) { a.name = text (g_app_info_get_display_name (G_APP_INFO (info.get()))); a.icon = iconOf (info.get()); }
        if (a.name.empty() && a.isBrowser) for (auto& b : browsersetup::known()) if (b.bundleId == a.id) a.name = b.name;
        if (name.empty()) name = get ("node.description");
        if (name.empty()) name = program;
        if (name.empty()) name = get ("node.name");
        if (a.name.empty()) a.name = name.empty() ? "Unknown app" : name;
        if (a.id.empty()) a.id = ! ids.empty() ? ids.front() : lower (a.name);
        return a;
    }

    void launch (GDesktopAppInfo* info, const std::string& urlOrFile)
    {
        char* uri = nullptr;
        if (! urlOrFile.empty()) uri = urlOrFile.front() == '/' ? g_filename_to_uri (urlOrFile.c_str(), nullptr, nullptr) : g_strdup (urlOrFile.c_str());
        GList one { uri, nullptr, nullptr };
        GError* error = nullptr;
        if (! g_app_info_launch_uris (G_APP_INFO (info), uri != nullptr ? &one : nullptr, nullptr, &error)) g_clear_error (&error);
        g_free (uri);
    }
}

desktopapps::App desktopapps::identify (const std::map<std::string, std::string>& props)
{
    static std::mutex mtx;
    static std::map<std::string, App> known;
    std::string key;
    for (auto* k : { "media.role", "pipewire.access.portal.app_id", "application.id", "application.icon-name", "application.icon_name", "application.process.binary", "application.name" })
    {
        if (const auto i = props.find (k); i != props.end()) key += i->second;
        key += '\n';
    }
    if (key.find_first_not_of ('\n') == std::string::npos) if (const auto i = props.find ("node.name"); i != props.end()) key += i->second;
    const std::lock_guard<std::mutex> lk (mtx);
    if (const auto i = known.find (key); i != known.end()) return i->second;
    if (known.size() > 500) known.clear();
    return known[key] = find (props);
}

namespace browsersetup
{
    const std::vector<Browser>& known()
    {
        static const std::vector<Browser> list {
            { "chrome",   "Google Chrome",  "google-chrome",  "google-chrome" },
            { "brave",    "Brave",          "brave-browser",  "brave-browser" },
            { "edge",     "Microsoft Edge", "microsoft-edge", "microsoft-edge" },
            { "vivaldi",  "Vivaldi",        "vivaldi-stable", "vivaldi-stable" },
            { "opera",    "Opera",          "opera",          "opera" },
            { "chromium", "Chromium",       "chromium",       "chromium" },
            { "firefox",  "Firefox",        "firefox",        "firefox" },
        };
        return list;
    }

    bool isInstalled (const std::string& id) { return openBrowser (id) != nullptr; }

    void openIn (const std::string& id, const std::string& urlOrFile)
    {
        if (const auto info = openBrowser (id)) launch (info.get(), urlOrFile);
    }

    // Every file manager answers to this; if there is none, the folder opens with what is there.
    void showInFileManager (const std::string& path)
    {
        char* uri = g_filename_to_uri (path.c_str(), nullptr, nullptr);
        if (uri == nullptr) return;
        const char* uris[] = { uri, nullptr };
        auto* bus = g_bus_get_sync (G_BUS_TYPE_SESSION, nullptr, nullptr);
        auto* answer = bus == nullptr ? nullptr : g_dbus_connection_call_sync (bus, "org.freedesktop.FileManager1", "/org/freedesktop/FileManager1", "org.freedesktop.FileManager1",
                                                                              "ShowItems", g_variant_new ("(^ass)", uris, ""), nullptr, G_DBUS_CALL_FLAGS_NONE, 3000, nullptr, nullptr);
        if (answer != nullptr) g_variant_unref (answer);
        else g_app_info_launch_default_for_uri (uri, nullptr, nullptr);
        if (bus != nullptr) g_object_unref (bus);
        g_free (uri);
    }
}
