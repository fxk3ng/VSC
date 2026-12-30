// The icon beside the clock, and the panel it opens. Desktops on Linux take such icons over the
// session bus ("StatusNotifierItem"): KDE by itself, GNOME with the extension that Ubuntu has built
// in, and most others. KDE says when the icon was clicked. GNOME only shows a menu, which an app
// describes on the bus as well ("dbusmenu"), so there is a short one. Nobody says which keys were
// held, so what the Option key does on a Mac is the middle button here, and an entry in that menu.
//
// The bus has a thread of its own. Everything else runs on the message thread.
#include "../MenuBar.h"
#include "../Platform.h"

#include <atomic>
#include <thread>
#include <vector>
#include <gio/gio.h>
#include <juce_gui_extra/juce_gui_extra.h>

namespace
{
    constexpr const char* itemPath = "/StatusNotifierItem";
    constexpr const char* menuPath = "/StatusNotifierItem/Menu";
    constexpr const char* itemName = "org.kde.StatusNotifierItem";
    constexpr const char* menuName = "com.canonical.dbusmenu";
    constexpr const char* watcher = "org.kde.StatusNotifierWatcher";

    constexpr const char* interfaces = R"xml(<node>
<interface name="org.kde.StatusNotifierItem">
 <property name="Category" type="s" access="read"/><property name="Id" type="s" access="read"/><property name="Title" type="s" access="read"/>
 <property name="Status" type="s" access="read"/><property name="WindowId" type="i" access="read"/><property name="IconThemePath" type="s" access="read"/>
 <property name="IconName" type="s" access="read"/><property name="IconPixmap" type="a(iiay)" access="read"/>
 <property name="ToolTip" type="(sa(iiay)ss)" access="read"/><property name="ItemIsMenu" type="b" access="read"/><property name="Menu" type="o" access="read"/>
 <method name="Activate"><arg type="i" direction="in"/><arg type="i" direction="in"/></method>
 <method name="SecondaryActivate"><arg type="i" direction="in"/><arg type="i" direction="in"/></method>
 <method name="ContextMenu"><arg type="i" direction="in"/><arg type="i" direction="in"/></method>
 <method name="Scroll"><arg type="i" direction="in"/><arg type="s" direction="in"/></method>
 <signal name="NewIcon"/><signal name="NewToolTip"/>
</interface>
<interface name="com.canonical.dbusmenu">
 <property name="Version" type="u" access="read"/><property name="TextDirection" type="s" access="read"/><property name="Status" type="s" access="read"/><property name="IconThemePath" type="as" access="read"/>
 <method name="GetLayout"><arg type="i" direction="in"/><arg type="i" direction="in"/><arg type="as" direction="in"/><arg type="u" direction="out"/><arg type="(ia{sv}av)" direction="out"/></method>
 <method name="GetGroupProperties"><arg type="ai" direction="in"/><arg type="as" direction="in"/><arg type="a(ia{sv})" direction="out"/></method>
 <method name="GetProperty"><arg type="i" direction="in"/><arg type="s" direction="in"/><arg type="v" direction="out"/></method>
 <method name="Event"><arg type="i" direction="in"/><arg type="s" direction="in"/><arg type="v" direction="in"/><arg type="u" direction="in"/></method>
 <method name="EventGroup"><arg type="a(isvu)" direction="in"/><arg type="ai" direction="out"/></method>
 <method name="AboutToShow"><arg type="i" direction="in"/><arg type="b" direction="out"/></method>
 <method name="AboutToShowGroup"><arg type="ai" direction="in"/><arg type="ai" direction="out"/><arg type="ai" direction="out"/></method>
 <signal name="ItemsPropertiesUpdated"><arg type="a(ia{sv})"/><arg type="a(ias)"/></signal>
 <signal name="LayoutUpdated"><arg type="u"/><arg type="i"/></signal>
</interface></node>)xml";

    enum Entry { controls = 1, devices, window, line, quit, numEntries };

    // As in tray/*.svg, for desktops that do not look there. In the orange of the app icon, which can be seen on light and dark.
    GVariant* picture (bool muted)
    {
        constexpr int size = 48;
        juce::Image image (juce::Image::ARGB, size, size, true);
        {
            juce::Graphics g (image);
            juce::Path curve, cross;
            curve.startNewSubPath (1.2f, 14.5f); curve.cubicTo (6.6f, 14.5f, 7.2f, 3.6f, 12.0f, 3.6f); curve.cubicTo (16.8f, 3.6f, 17.4f, 14.5f, 22.8f, 14.5f);
            cross.startNewSubPath (9.4f, 15.6f); cross.lineTo (14.6f, 10.4f); cross.startNewSubPath (9.4f, 10.4f); cross.lineTo (14.6f, 15.6f);
            g.addTransform (juce::AffineTransform::translation (0.0f, 3.3f).scaled ((float) size / 24.0f));
            g.setColour (juce::Colour (0xfff57c00));
            const juce::PathStrokeType line (2.0f, juce::PathStrokeType::curved, juce::PathStrokeType::rounded);
            g.strokePath (curve, line);
            if (muted) g.strokePath (cross, line);
            g.fillEllipse (8.5f, 0.1f, 7.0f, 7.0f);
        }
        std::vector<guint8> bytes;
        for (int y = 0; y < size; ++y)
            for (int x = 0; x < size; ++x)
            {
                const auto c = image.getPixelAt (x, y);
                for (const auto b : { c.getAlpha(), c.getRed(), c.getGreen(), c.getBlue() }) bytes.push_back (b);
            }
        GVariantBuilder all;
        g_variant_builder_init (&all, G_VARIANT_TYPE ("a(iiay)"));
        g_variant_builder_add (&all, "(ii@ay)", size, size, g_variant_new_fixed_array (G_VARIANT_TYPE_BYTE, bytes.data(), bytes.size(), 1));
        return g_variant_builder_end (&all);
    }
}

//==============================================================================
// The page in a small window without a frame. It closes when another window gets the keyboard.
class MenuPanel : public juce::Component, private juce::Timer
{
public:
    explicit MenuPanel (juce::String u) : url (std::move (u)), page (*this)
    {
        setOpaque (true);
        setName ("VSC");
        setAlwaysOnTop (true);
        addAndMakeVisible (page);
        setSize (width, 300);
    }

    // at: where the icon was clicked, if the desktop says so. Else it goes to the end of the bar that the desktop has.
    void open (juce::Point<int> at, bool withMore)
    {
        if (isVisible()) return;
        more = shown = withMore;
        auto& displays = juce::Desktop::getInstance().getDisplays();
        const auto* d = at.isOrigin() ? displays.getPrimaryDisplay() : displays.getDisplayForPoint (at);
        if (d == nullptr) return;
        room = d->userArea.reduced (6);
        const bool below = at.isOrigin() && d->userArea.getBottom() < d->totalArea.getBottom();
        corner = at.isOrigin() ? juce::Point<int> (room.getRight(), below ? room.getBottom() : room.getY()) : at;
        if (! requested) { requested = true; page.goToURL (url); }
        addToDesktop (0);                                     // no frame, and not in the task bar
        place();
        setVisible (true);
        toFront (true);
        if (loaded) { page.evaluateJavascript (platform::saySeen (true)); sayMore(); }
        hadFocus = false;
        startTimer (100);
    }

    void close()
    {
        if (! isVisible()) return;
        stopTimer();
        setVisible (false);
        page.evaluateJavascript (platform::saySeen (false));
        closedAt = juce::Time::getMillisecondCounter();
    }

    void sayMore() { page.evaluateJavascript (more ? "location.hash='more'" : "location.hash=''"); }
    void setHeight (int h, bool withMore) { shown = withMore; heights[shown] = juce::jlimit (80, 4000, h); if (isVisible()) place(); }
    bool closedJustNow() const { return juce::Time::getMillisecondCounter() - closedAt < 300; }      // by the click that is about to open it again

    // Beside the visible area until it is drawn, and a little narrower there; see ControlsView.
    void resized() override { page.setBounds (loaded ? getLocalBounds().reduced (1) : getLocalBounds().withX (getWidth()).withTrimmedRight (1)); }
    void paint (juce::Graphics& g) override { g.fillAll (juce::Colour (0xff17181a)); }
    void paintOverChildren (juce::Graphics& g) override { g.setColour (juce::Colour (0xff3a3e43)); g.drawRect (getLocalBounds()); }

private:
    struct Page : juce::WebBrowserComponent
    {
        explicit Page (MenuPanel& p) : WebBrowserComponent (Options().withKeepPageLoadedWhenBrowserIsHidden()), panel (p) {}
        bool pageAboutToLoad (const juce::String& to) override { return to == "about:blank" || to.upToFirstOccurrenceOf ("#", false, false) == panel.url; }
        void newWindowAttemptingToLoad (const juce::String&) override {}
        void pageFinishedLoading (const juce::String& u) override { if (u != "about:blank") { panel.loaded = true; panel.resized(); panel.sayMore(); if (! panel.isVisible()) evaluateJavascript (platform::saySeen (false)); } }
        bool pageLoadHadNetworkError (const juce::String&) override { panel.requested = false; return false; }                  // the next click tries again
        MenuPanel& panel;
    };

    void place()
    {
        const int h = juce::jmin (heights[shown] + 2, room.getHeight());
        const bool above = corner.y > room.getCentreY();
        setBounds (juce::Rectangle<int> (corner.x - width / 2, above ? corner.y - h : corner.y, width, h).constrainedWithin (room));
    }

    void timerCallback() override
    {
        const auto* peer = getPeer();
        const bool has = peer != nullptr && peer->isFocused();
        if (hadFocus && ! has) close();
        hadFocus = hadFocus || has;
    }

    static constexpr int width = 382;
    const juce::String url;
    int heights[2] { 300, 300 };                              // of the page without and with more
    bool requested = false, loaded = false, hadFocus = false;
    bool more = false, shown = false;                          // what was asked for, and what the page has now
    juce::uint32 closedAt = 0;
    juce::Point<int> corner;
    juce::Rectangle<int> room;
    Page page;
};

//==============================================================================
struct MenuBar::Pimpl
{
    Pimpl (juce::String url, std::function<bool()> can, std::function<void()> open) : canLoad (std::move (can)), openWindow (std::move (open))
    {
        if (platform::hasWebView()) panel = std::make_unique<MenuPanel> (url);
        bus = std::thread ([this] { run(); });
    }

    ~Pimpl()
    {
        g_main_context_invoke (context, [] (gpointer l) -> gboolean { g_main_loop_quit (static_cast<GMainLoop*> (l)); return G_SOURCE_REMOVE; }, loop);
        bus.join();
        g_main_loop_unref (loop);
        g_main_context_unref (context);
    }

    void open (juce::Point<int> at, bool more = false)
    {
        if (panel == nullptr || ! canLoad()) return openWindow();
        if (panel->isVisible()) panel->close();
        else if (! panel->closedJustNow()) panel->open (at, more);
    }

    void setMuted (bool m)
    {
        if (muted.exchange (m) == m) return;
        g_main_context_invoke (context, [] (gpointer p) -> gboolean
        {
            auto& me = *static_cast<Pimpl*> (p);
            if (me.connection == nullptr) return G_SOURCE_REMOVE;
            for (auto* name : { "NewIcon", "NewToolTip" }) g_dbus_connection_emit_signal (me.connection, nullptr, itemPath, itemName, name, nullptr, nullptr);
            return G_SOURCE_REMOVE;
        }, this);
    }

    std::function<bool()> canLoad;
    std::function<void()> openWindow;
    std::unique_ptr<MenuPanel> panel;
    std::atomic<bool> there { false }, muted { false };

private:
    // ---- on the thread of the bus ----
    void run()
    {
        g_main_context_push_thread_default (context);
        connection = g_bus_get_sync (G_BUS_TYPE_SESSION, nullptr, nullptr);                                  // none, if VSC was started without a desktop
        GDBusNodeInfo* node = nullptr;
        guint item = 0, menu = 0, watch = 0, hosts = 0;
        if (connection != nullptr)
        {
            node = g_dbus_node_info_new_for_xml (interfaces, nullptr);
            static const GDBusInterfaceVTable table { called, asked, nullptr, {} };
            item = g_dbus_connection_register_object (connection, itemPath, node->interfaces[0], &table, this, nullptr, nullptr);
            menu = g_dbus_connection_register_object (connection, menuPath, node->interfaces[1], &table, this, nullptr, nullptr);
            // The part of the desktop that shows the icons can start later than VSC, or again.
            watch = g_bus_watch_name_on_connection (connection, watcher, G_BUS_NAME_WATCHER_FLAGS_NONE,
                [] (GDBusConnection*, const gchar*, const gchar*, gpointer p) { static_cast<Pimpl*> (p)->enrol(); },
                [] (GDBusConnection*, const gchar*, gpointer p) { static_cast<Pimpl*> (p)->there = false; }, this, nullptr);
            hosts = g_dbus_connection_signal_subscribe (connection, watcher, watcher, nullptr, "/StatusNotifierWatcher", nullptr, G_DBUS_SIGNAL_FLAGS_NONE,
                [] (GDBusConnection*, const gchar*, const gchar*, const gchar*, const gchar* signal, GVariant*, gpointer p)
                { if (juce::String (signal).startsWith ("StatusNotifierHost")) static_cast<Pimpl*> (p)->look(); }, this, nullptr);
        }
        g_main_loop_run (loop);
        if (connection != nullptr)
        {
            g_dbus_connection_signal_unsubscribe (connection, hosts);
            g_bus_unwatch_name (watch);
            g_dbus_connection_unregister_object (connection, menu);
            g_dbus_connection_unregister_object (connection, item);
            g_dbus_node_info_unref (node);
            g_dbus_connection_flush_sync (connection, nullptr, nullptr);
            g_object_unref (connection);
            connection = nullptr;
        }
        g_main_context_pop_thread_default (context);
    }

    GVariant* ask (const char* interface, const char* method, GVariant* args)
    {
        return g_dbus_connection_call_sync (connection, watcher, "/StatusNotifierWatcher", interface, method, args, nullptr, G_DBUS_CALL_FLAGS_NO_AUTO_START, 2000, nullptr, nullptr);
    }
    void enrol()
    {
        if (auto* r = ask (watcher, "RegisterStatusNotifierItem", g_variant_new ("(s)", g_dbus_connection_get_unique_name (connection)))) { g_variant_unref (r); look(); }
    }
    // Whether something shows the icons.
    void look()
    {
        gboolean shows = FALSE;
        if (auto* r = ask ("org.freedesktop.DBus.Properties", "Get", g_variant_new ("(ss)", watcher, "IsStatusNotifierHostRegistered")))
        {
            GVariant* v = nullptr;
            g_variant_get (r, "(v)", &v);
            if (g_variant_is_of_type (v, G_VARIANT_TYPE_BOOLEAN)) shows = g_variant_get_boolean (v);
            g_variant_unref (v); g_variant_unref (r);
        }
        there = shows;
    }

    void onMessageThread (std::function<void (Pimpl&)> what)
    {
        juce::MessageManager::callAsync ([what = std::move (what), me = std::weak_ptr<Pimpl*> (self)] { if (const auto p = me.lock()) what (**p); });
    }
    void choose (int entry)
    {
        if (entry == controls) onMessageThread ([] (Pimpl& p) { p.open ({}); });
        if (entry == devices)  onMessageThread ([] (Pimpl& p) { p.open ({}, true); });
        if (entry == window)   onMessageThread ([] (Pimpl& p) { p.openWindow(); });
        if (entry == quit)     onMessageThread ([] (Pimpl&) { juce::JUCEApplicationBase::quit(); });
    }

    GVariant* propertiesOf (int entry) const
    {
        GVariantDict d;
        g_variant_dict_init (&d, nullptr);
        if (entry == 0)        g_variant_dict_insert (&d, "children-display", "s", "submenu");
        if (entry == controls) { g_variant_dict_insert (&d, "label", "s", "Volumes"); g_variant_dict_insert (&d, "visible", "b", (gboolean) (panel != nullptr)); }
        if (entry == devices)  { g_variant_dict_insert (&d, "label", "s", "Volumes, devices and format"); g_variant_dict_insert (&d, "visible", "b", (gboolean) (panel != nullptr)); }
        if (entry == window)   g_variant_dict_insert (&d, "label", "s", "Open VSC Engine");
        if (entry == line)     g_variant_dict_insert (&d, "type", "s", "separator");
        if (entry == quit)     g_variant_dict_insert (&d, "label", "s", "Quit VSC");
        return g_variant_dict_end (&d);
    }
    GVariant* layoutOf (int entry, bool withChildren) const
    {
        GVariantBuilder children;
        g_variant_builder_init (&children, G_VARIANT_TYPE ("av"));
        if (entry == 0 && withChildren)
            for (int i = 1; i < numEntries; ++i) g_variant_builder_add (&children, "v", layoutOf (i, false));
        return g_variant_new ("(i@a{sv}av)", entry, propertiesOf (entry), &children);
    }

    static void called (GDBusConnection*, const gchar*, const gchar*, const gchar*, const gchar* name, GVariant* args, GDBusMethodInvocation* call, gpointer p)
    {
        auto& me = *static_cast<Pimpl*> (p);
        const juce::String method (name);
        auto answer = [call] (GVariant* v) { g_dbus_method_invocation_return_value (call, v); };
        auto is = [] (int i) { return i >= 0 && i < numEntries; };

        if (method == "Activate" || method == "SecondaryActivate")
        {
            gint x = 0, y = 0;
            g_variant_get (args, "(ii)", &x, &y);
            me.onMessageThread ([x, y, more = method != "Activate"] (Pimpl& o) { o.open ({ x, y }, more); });
            answer (nullptr);
        }
        else if (method == "GetLayout")
        {
            gint parent = 0, depth = 0;
            g_variant_get (args, "(iias)", &parent, &depth, nullptr);
            answer (g_variant_new ("(u@(ia{sv}av))", 1u, me.layoutOf (is (parent) ? parent : 0, depth != 0)));
        }
        else if (method == "GetGroupProperties")
        {
            GVariantIter* ids = nullptr;
            g_variant_get (args, "(aias)", &ids, nullptr);
            GVariantBuilder all;
            g_variant_builder_init (&all, G_VARIANT_TYPE ("a(ia{sv})"));
            if (g_variant_iter_n_children (ids) == 0) for (int i = 0; i < numEntries; ++i) g_variant_builder_add (&all, "(i@a{sv})", i, me.propertiesOf (i));
            for (gint i = 0; g_variant_iter_next (ids, "i", &i);) if (is (i)) g_variant_builder_add (&all, "(i@a{sv})", i, me.propertiesOf (i));
            g_variant_iter_free (ids);
            answer (g_variant_new ("(a(ia{sv}))", &all));
        }
        else if (method == "GetProperty")
        {
            gint i = 0; const gchar* key = nullptr;
            g_variant_get (args, "(i&s)", &i, &key);
            auto* all = g_variant_ref_sink (me.propertiesOf (is (i) ? i : 0));
            auto* v = g_variant_lookup_value (all, key, nullptr);
            answer (g_variant_new ("(v)", v != nullptr ? v : g_variant_new_string ("")));
            if (v != nullptr) g_variant_unref (v);
            g_variant_unref (all);
        }
        else if (method == "Event")
        {
            gint i = 0; const gchar* what = nullptr;
            g_variant_get (args, "(i&svu)", &i, &what, nullptr, nullptr);
            if (g_strcmp0 (what, "clicked") == 0) me.choose (i);
            answer (nullptr);
        }
        else if (method == "EventGroup")
        {
            GVariantIter* events = nullptr;
            g_variant_get (args, "(a(isvu))", &events);
            gint i = 0; const gchar* what = nullptr;
            while (g_variant_iter_next (events, "(i&svu)", &i, &what, nullptr, nullptr)) if (g_strcmp0 (what, "clicked") == 0) me.choose (i);
            g_variant_iter_free (events);
            answer (g_variant_new ("(@ai)", g_variant_new_array (G_VARIANT_TYPE_INT32, nullptr, 0)));
        }
        else if (method == "AboutToShow")      answer (g_variant_new ("(b)", FALSE));
        else if (method == "AboutToShowGroup") answer (g_variant_new ("(@ai@ai)", g_variant_new_array (G_VARIANT_TYPE_INT32, nullptr, 0), g_variant_new_array (G_VARIANT_TYPE_INT32, nullptr, 0)));
        else answer (nullptr);                                                 // the wheel, and "show your own menu"
    }

    static GVariant* asked (GDBusConnection*, const gchar*, const gchar*, const gchar* interface, const gchar* name, GError**, gpointer p)
    {
        const auto& me = *static_cast<Pimpl*> (p);
        const juce::String key (name);
        const bool muted = me.muted, menu = g_strcmp0 (interface, menuName) == 0;
        const auto folder = platform::resource ("tray").getFullPathName();
        if (key == "Version")       return g_variant_new_uint32 (3);
        if (key == "TextDirection") return g_variant_new_string ("ltr");
        if (key == "Status")        return g_variant_new_string (menu ? "normal" : "Active");
        if (key == "IconThemePath")
        {
            if (! menu) return g_variant_new_string (folder.toRawUTF8());
            const char* none[] { nullptr };
            return g_variant_new_strv (none, 0);
        }
        if (key == "Category")   return g_variant_new_string ("Hardware");
        if (key == "Id")         return g_variant_new_string ("vsc");
        if (key == "Title")      return g_variant_new_string ("VSC");
        if (key == "WindowId")   return g_variant_new_int32 (0);
        if (key == "IconName")   return g_variant_new_string (muted ? "vsc-muted-symbolic" : "vsc-symbolic");
        if (key == "IconPixmap") return picture (muted);
        if (key == "ToolTip")    return g_variant_new ("(s@a(iiay)ss)", "", g_variant_new_array (G_VARIANT_TYPE ("(iiay)"), nullptr, 0), "VSC", muted ? "Muted" : "");
        if (key == "ItemIsMenu") return g_variant_new_boolean (FALSE);
        return g_variant_new_object_path (menuPath);
    }

    GMainContext* const context = g_main_context_new();
    GMainLoop* const loop = g_main_loop_new (context, FALSE);
    GDBusConnection* connection = nullptr;
    const std::shared_ptr<Pimpl*> self = std::make_shared<Pimpl*> (this);
    std::thread bus;
};

//==============================================================================
MenuBar::MenuBar (juce::String url, std::function<bool()> canLoad, std::function<void()> openWindow)
    : pimpl (std::make_unique<Pimpl> (std::move (url), std::move (canLoad), std::move (openWindow))) {}
MenuBar::~MenuBar() = default;

bool MenuBar::isThere() const       { return pimpl->there; }
void MenuBar::open (bool more)      { if (pimpl->panel == nullptr || ! pimpl->panel->isVisible()) pimpl->open ({}, more); }
void MenuBar::close()               { if (pimpl->panel != nullptr) pimpl->panel->close(); }
void MenuBar::setHeight (int h, bool more) { if (pimpl->panel != nullptr) pimpl->panel->setHeight (h, more); }
void MenuBar::setMuted (bool m)     { pimpl->setMuted (m); }

// A window that is not there is not in the task bar either, and a second start is in Session.h.
void MenuBar::setInDock (bool) {}
void MenuBar::leaveFullScreen (void*, std::function<void()> then) { then(); }
void MenuBar::onReopen (std::function<void()>) {}
