#include "Graph.h"

#include <algorithm>
#include <cerrno>
#include <cmath>
#include <cstdlib>
#include <chrono>
#include <cstring>
#include <mutex>
#include <set>

#include <pipewire/pipewire.h>
#include <pipewire/extensions/metadata.h>
#include <spa/param/audio/format-utils.h>
#include <spa/param/audio/raw.h>
#include <spa/param/props.h>
#include <spa/pod/builder.h>
#include <spa/pod/iter.h>
#include <spa/pod/parser.h>
#include <spa/utils/json.h>
#include <spa/utils/result.h>

namespace pipewire
{
namespace
{
    using Props = std::map<std::string, std::string>;

    void take (Props& to, const spa_dict* from)
    {
        if (from == nullptr) return;
        for (uint32_t i = 0; i < from->n_items; ++i)
            if (from->items[i].key != nullptr) to[from->items[i].key] = from->items[i].value != nullptr ? from->items[i].value : "";
    }
    std::string text (const spa_dict* d, const char* key)
    {
        const char* v = d != nullptr ? spa_dict_lookup (d, key) : nullptr;
        return v != nullptr ? v : "";
    }
    uint32_t number (const std::string& s) { return (uint32_t) std::strtoul (s.c_str(), nullptr, 10); }

    // { "name": "..." }, which is how the default devices are written.
    std::string nameIn (const std::string& json)
    {
        spa_json whole, object;
        char key[64], value[512];
        const char* skipped = nullptr;
        spa_json_init (&whole, json.c_str(), json.size());
        if (spa_json_enter_object (&whole, &object) <= 0) return {};
        while (spa_json_get_string (&object, key, sizeof (key)) > 0)
        {
            if (std::strcmp (key, "name") == 0) return spa_json_get_string (&object, value, sizeof (value)) > 0 ? value : "";
            if (spa_json_next (&object, &skipped) <= 0) break;
        }
        return {};
    }

    std::vector<float> floats (const spa_pod& pod)
    {
        float v[SPA_AUDIO_MAX_CHANNELS];
        const auto n = spa_pod_copy_array (&pod, SPA_TYPE_Float, v, SPA_AUDIO_MAX_CHANNELS);
        return { v, v + n };
    }

    bool alike (const std::vector<float>& a, const std::vector<float>& b)
    {
        if (a.size() != b.size()) return false;
        for (size_t i = 0; i < a.size(); ++i) if (std::fabs (a[i] - b[i]) > 1e-5f + 1e-4f * std::fabs (a[i])) return false;
        return true;
    }

    // Sets the volumes of a node. Those that the app and the system set, or soft ones: they take
    // the place of the others in what is heard, until somebody sets the others again.
    void writeVolumes (pw_proxy* node, const std::vector<float>& v, bool mute, bool soft)
    {
        if (node == nullptr || v.empty()) return;
        uint8_t space[1024];
        spa_pod_builder b;
        spa_pod_builder_init (&b, space, sizeof (space));
        spa_pod_frame f;
        spa_pod_builder_push_object (&b, &f, SPA_TYPE_OBJECT_Props, SPA_PARAM_Props);
        spa_pod_builder_prop (&b, soft ? SPA_PROP_softMute : SPA_PROP_mute, 0);
        spa_pod_builder_bool (&b, mute);
        spa_pod_builder_prop (&b, soft ? SPA_PROP_softVolumes : SPA_PROP_channelVolumes, 0);
        spa_pod_builder_array (&b, sizeof (float), SPA_TYPE_Float, (uint32_t) v.size(), v.data());
        if (auto* pod = (spa_pod*) spa_pod_builder_pop (&b, &f)) pw_node_set_param ((pw_node*) node, SPA_PARAM_Props, 0, pod);
    }
}

//==============================================================================
std::string Node::name() const
{
    for (auto* key : { "node.description", "node.nick", "node.name" }) if (auto s = get (key); ! s.empty()) return s;
    return {};
}

std::vector<Port> Node::side (bool output, bool monitor) const
{
    std::vector<Port> v;
    for (auto& p : ports) if (p.output == output && p.monitor == monitor) v.push_back (p);
    return v;
}

// A virtual microphone, of a noise filter say, is a sink that is worn the other way round: its
// outputs are called monitors, too.
std::vector<Port> Node::heard() const
{
    const auto own = side (true);
    return own.empty() ? side (true, true) : own;
}

bool Node::plays (int rate) const
{
    if (rates.empty()) return true;                           // it does not say
    if (anyRate) return rate >= rates.front() && rate <= rates.back();
    return std::find (rates.begin(), rates.end(), rate) != rates.end();
}

//==============================================================================
struct Graph::Impl
{
    struct NodeObject
    {
        Impl* owner = nullptr;
        pw_proxy* proxy = nullptr;
        spa_hook hook {};
        bool asked = false;                                   // for its volumes and sample rates
        bool softMute = false;
        int answersDue = 0, repeats = 0;                      // see applyGain
        std::chrono::steady_clock::time_point repeatsSince;
        Node node;
    };
    struct ClientObject { pw_proxy* proxy = nullptr; spa_hook hook {}; Props props; };
    struct Table { pw_proxy* proxy = nullptr; spa_hook hook {}; Props values; Impl* owner = nullptr; };          // "metadata"
    struct PortObject { uint32_t node = 0; Port port; };
    struct Made { Impl* owner = nullptr; pw_proxy* proxy = nullptr; spa_hook hook {}; uint32_t id = SPA_ID_INVALID; bool volumeSet = false; };
    struct Listener { std::function<void()> call; };

    pw_thread_loop* loop = nullptr;
    pw_context* context = nullptr;
    pw_core* core = nullptr;
    pw_registry* registry = nullptr;
    spa_hook coreHook {}, registryHook {};
    spa_source *noticeTimer = nullptr, *retryTimer = nullptr, *swapTimer = nullptr;
    bool wanted = false, noticeDue = false, swapDue = false;
    std::string cycle;
    int synced = -1;
    std::string serverVersion;

    std::map<uint32_t, std::unique_ptr<NodeObject>> nodes;
    std::map<uint32_t, std::unique_ptr<ClientObject>> clients;
    std::map<uint32_t, PortObject> ports;
    std::map<uint32_t, Link> links;
    Table defaults, settings;

    std::vector<std::string> channels;                        // of the virtual device
    std::vector<std::unique_ptr<Made>> made;                  // the new one last
    Volume deviceVolume;
    std::map<uint32_t, float> gains;                          // of nodes, only those that are not 1
    std::set<Wires::Impl*> wires;
    std::vector<std::shared_ptr<Listener>> listeners;

    struct Lock
    {
        explicit Lock (Impl& i) : impl (i) { if (impl.loop != nullptr) pw_thread_loop_lock (impl.loop); }
        ~Lock() { if (impl.loop != nullptr) pw_thread_loop_unlock (impl.loop); }
        Impl& impl;
    };

    Impl()
    {
        pw_init (nullptr, nullptr);
        loop = pw_thread_loop_new ("vsc-pipewire", nullptr);
        if (loop == nullptr) return;
        auto* l = pw_thread_loop_get_loop (loop);
        context = pw_context_new (l, pw_properties_new ("application.name", "VSC", nullptr), 0);
        noticeTimer = pw_loop_add_timer (l, [] (void* d, uint64_t) { ((Impl*) d)->notice(); }, this);
        retryTimer  = pw_loop_add_timer (l, [] (void* d, uint64_t) { ((Impl*) d)->reconnect(); }, this);
        swapTimer   = pw_loop_add_timer (l, [] (void* d, uint64_t) { ((Impl*) d)->dropOldDevices(); }, this);
        pw_thread_loop_start (loop);
    }

    ~Impl()
    {
        if (loop == nullptr) return;
        { Lock lk (*this); wanted = false; close(); }
        pw_thread_loop_stop (loop);
        if (context != nullptr) pw_context_destroy (context);
        pw_thread_loop_destroy (loop);
    }

    void after (spa_source* timer, int ms)
    {
        timespec t { ms / 1000, (ms % 1000) * 1000000L + 1 };
        pw_loop_update_timer (pw_thread_loop_get_loop (loop), timer, &t, nullptr, false);
    }

    //---- telling others ------------------------------------------------------
    void changed()
    {
        if (! noticeDue) { noticeDue = true; after (noticeTimer, 4); }
    }
    void notice()
    {
        noticeDue = false;
        const auto all = listeners;                           // one of them may leave meanwhile
        for (auto& l : all) if (l->call) l->call();
    }

    //---- connection ----------------------------------------------------------
    bool open()
    {
        if (core != nullptr) return true;
        if (context == nullptr) return false;
        core = pw_context_connect (context, nullptr, 0);
        if (core == nullptr) return false;
        static const pw_core_events coreEvents = [] {
            pw_core_events e {};
            e.version = PW_VERSION_CORE_EVENTS;
            e.info = [] (void* d, const pw_core_info* i) { if (i->version != nullptr) ((Impl*) d)->serverVersion = i->version; };
            e.done = [] (void* d, uint32_t id, int seq) { if (id == PW_ID_CORE) { ((Impl*) d)->synced = seq; pw_thread_loop_signal (((Impl*) d)->loop, false); } };
            e.error = [] (void* d, uint32_t id, int, int res, const char*)
            {
                auto& me = *(Impl*) d;
                if (id == PW_ID_CORE && res == -EPIPE) me.after (me.retryTimer, 1);          // PipeWire has ended. Not from in here
            };
            return e;
        }();
        static const pw_registry_events registryEvents = [] {
            pw_registry_events e {};
            e.version = PW_VERSION_REGISTRY_EVENTS;
            e.global = [] (void* d, uint32_t id, uint32_t, const char* type, uint32_t, const spa_dict* p) { ((Impl*) d)->appeared (id, type, p); };
            e.global_remove = [] (void* d, uint32_t id) { ((Impl*) d)->vanished (id); };
            return e;
        }();
        coreHook = {}; registryHook = {};
        pw_core_add_listener (core, &coreHook, &coreEvents, this);
        registry = pw_core_get_registry (core, PW_VERSION_REGISTRY, 0);
        pw_registry_add_listener (registry, &registryHook, &registryEvents, this);
        if (! channels.empty()) create();
        return true;
    }

    template <typename T> static void drop (T& object)
    {
        if (object.proxy == nullptr) return;
        spa_hook_remove (&object.hook);
        pw_proxy_destroy (object.proxy);
        object.proxy = nullptr;
    }

    void close()
    {
        if (core == nullptr) return;
        dropWires();
        for (auto& m : made) drop (*m);
        made.clear();
        for (auto& n : nodes) drop (*n.second);
        for (auto& c : clients) drop (*c.second);
        for (auto* t : { &defaults, &settings }) { drop (*t); t->values.clear(); }
        nodes.clear(); clients.clear(); ports.clear(); links.clear(); gains.clear();
        spa_hook_remove (&registryHook);
        pw_proxy_destroy ((pw_proxy*) registry);
        spa_hook_remove (&coreHook);
        pw_core_disconnect (core);
        core = nullptr; registry = nullptr; synced = -1;
        changed();
    }

    // The session manager needs a moment after PipeWire is back.
    void reconnect()
    {
        close();
        if (wanted && ! open()) after (retryTimer, 1000);
    }

    bool roundTrip (int seconds)
    {
        if (core == nullptr || pw_thread_loop_in_thread (loop)) return false;
        const int want = pw_core_sync (core, PW_ID_CORE, 0);
        while (core != nullptr && synced != want)
            if (pw_thread_loop_timed_wait (loop, seconds) != 0) return false;
        return core != nullptr;
    }

    //---- what is there -------------------------------------------------------
    void appeared (uint32_t id, const char* type, const spa_dict* props)
    {
        if (std::strcmp (type, PW_TYPE_INTERFACE_Node) == 0)          addNode (id, props);
        else if (std::strcmp (type, PW_TYPE_INTERFACE_Port) == 0)     addPort (id, props);
        else if (std::strcmp (type, PW_TYPE_INTERFACE_Client) == 0)   addClient (id, props);
        else if (std::strcmp (type, PW_TYPE_INTERFACE_Metadata) == 0) addTable (id, props);
        else if (std::strcmp (type, PW_TYPE_INTERFACE_Link) == 0)
            links[id] = { id, number (text (props, "link.output.node")), number (text (props, "link.output.port")),
                              number (text (props, "link.input.node")),  number (text (props, "link.input.port")) };
        else return;
        changed();
    }

    void vanished (uint32_t id)
    {
        if (auto n = nodes.find (id); n != nodes.end()) { drop (*n->second); nodes.erase (n); gains.erase (id); }
        else if (auto c = clients.find (id); c != clients.end()) { drop (*c->second); clients.erase (c); }
        else if (auto l = links.find (id); l != links.end())
        {
            const auto from = l->second.outNode;
            links.erase (l);
            letGo (from);
        }
        else if (ports.erase (id) == 0) return;
        changed();
    }

    void addNode (uint32_t id, const spa_dict* props)
    {
        auto o = std::make_unique<NodeObject>();
        o->owner = this;
        o->node.id = id;
        o->node.serial = number (text (props, "object.serial"));
        if (o->node.serial == 0) o->node.serial = id;
        take (o->node.props, props);
        static const pw_node_events events = [] {
            pw_node_events e {};
            e.version = PW_VERSION_NODE_EVENTS;
            e.info = [] (void* d, const pw_node_info* i) { auto& n = *(NodeObject*) d; n.owner->nodeInfo (n, i); };
            e.param = [] (void* d, int, uint32_t what, uint32_t, uint32_t, const spa_pod* p)
            {
                auto& n = *(NodeObject*) d;
                if (what == SPA_PARAM_Props) n.owner->nodeProps (n, p);
                else if (what == SPA_PARAM_EnumFormat) n.owner->nodeFormat (n, p);
            };
            return e;
        }();
        o->proxy = (pw_proxy*) pw_registry_bind (registry, id, PW_TYPE_INTERFACE_Node, PW_VERSION_NODE, 0);
        if (o->proxy != nullptr) pw_node_add_listener ((pw_node*) o->proxy, &o->hook, &events, o.get());
        nodes[id] = std::move (o);
    }

    void nodeInfo (NodeObject& n, const pw_node_info* i)
    {
        if (i->change_mask & PW_NODE_CHANGE_MASK_PROPS) take (n.node.props, i->props);
        if (i->change_mask & PW_NODE_CHANGE_MASK_STATE) n.node.running = i->state == PW_NODE_STATE_RUNNING;
        if (! n.asked)
        {
            n.asked = true;
            uint32_t props = SPA_PARAM_Props;
            const bool stream = n.node.is ("Stream/Output/Audio"), device = n.node.get ("media.class").rfind ("Audio/", 0) == 0;
            if (stream || n.node.uid() == deviceUid) pw_node_subscribe_params ((pw_node*) n.proxy, &props, 1);
            if (device) pw_node_enum_params ((pw_node*) n.proxy, 0, SPA_PARAM_EnumFormat, 0, 32, nullptr);
        }
        changed();
    }

    void nodeProps (NodeObject& n, const spa_pod* pod)
    {
        if (pod == nullptr || ! spa_pod_is_object_type (pod, SPA_TYPE_OBJECT_Props)) return;
        const auto volumes = n.node.volumes;
        const bool mute = n.node.mute;
        const auto* object = (const spa_pod_object*) pod;
        spa_pod_prop* p = nullptr;
        SPA_POD_OBJECT_FOREACH (object, p)
        {
            if (p->key == SPA_PROP_channelVolumes)   n.node.volumes = floats (p->value);
            else if (p->key == SPA_PROP_softVolumes) n.node.soft = floats (p->value);
            else if (p->key == SPA_PROP_mute)        spa_pod_get_bool (&p->value, &n.node.mute);
            else if (p->key == SPA_PROP_softMute)    spa_pod_get_bool (&p->value, &n.softMute);
        }
        if (! made.empty() && made.back()->id == n.node.id && ! n.node.volumes.empty())
        {
            auto& m = *made.back();
            if (! m.volumeSet && ! deviceVolume.channels.empty()) writeVolumes (n.proxy, sized (deviceVolume.channels), deviceVolume.mute, false);
            else deviceVolume = { n.node.volumes, n.node.mute };
            m.volumeSet = true;
        }
        const bool answer = n.answersDue > 0;
        if (answer) --n.answersDue;
        if (const auto g = gains.find (n.node.id); g != gains.end() && ! n.node.volumes.empty()) applyGain (n, g->second, ! answer);
        if (volumes != n.node.volumes || mute != n.node.mute) changed();                  // what the mixer sets itself is no news
    }

    static std::vector<float> sized (std::vector<float> v) { v.resize ((size_t) deviceChannels, v.empty() ? 1.0f : v.front()); return v; }

    void nodeFormat (NodeObject& n, const spa_pod* pod)
    {
        const auto* p = pod != nullptr ? spa_pod_find_prop (pod, nullptr, SPA_FORMAT_AUDIO_rate) : nullptr;
        if (p == nullptr) return;
        uint32_t count = 0, choice = SPA_CHOICE_None;
        const auto* values = spa_pod_get_values (&p->value, &count, &choice);
        if (values == nullptr || values->type != SPA_TYPE_Int || count == 0) return;
        const auto* v = (const int32_t*) SPA_POD_BODY_CONST (values);
        std::vector<int> rates (choice == SPA_CHOICE_None ? v : v + std::min (1u, count - 1), v + count);     // a choice begins with the usual one
        if (choice == SPA_CHOICE_Range || choice == SPA_CHOICE_Step) { rates.resize (2, rates.front()); n.node.anyRate = true; }
        std::sort (rates.begin(), rates.end());
        if (rates.size() > n.node.rates.size() || n.node.anyRate) n.node.rates = rates;
        changed();
    }

    void addPort (uint32_t id, const spa_dict* props)
    {
        PortObject p;
        p.node = number (text (props, "node.id"));
        p.port.id = id;
        p.port.index = (int) number (text (props, "port.id"));
        p.port.output = text (props, "port.direction") == "out";
        p.port.monitor = text (props, "port.monitor") == "true";
        p.port.name = text (props, "port.name");
        p.port.channel = text (props, "audio.channel");
        const auto dsp = text (props, "format.dsp");
        if (dsp.find ("audio") == std::string::npos) return;          // MIDI and video have ports, too
        ports[id] = p;
        if (made.size() > 1 && p.node == made.back()->id && ! swapDue) { swapDue = true; after (swapTimer, 150); }
    }

    void addClient (uint32_t id, const spa_dict* props)
    {
        auto c = std::make_unique<ClientObject>();
        take (c->props, props);
        static const pw_client_events events = [] {
            pw_client_events e {};
            e.version = PW_VERSION_CLIENT_EVENTS;
            e.info = [] (void* d, const pw_client_info* i) { take (((ClientObject*) d)->props, i->props); Graph::get().impl->changed(); };
            return e;
        }();
        c->proxy = (pw_proxy*) pw_registry_bind (registry, id, PW_TYPE_INTERFACE_Client, PW_VERSION_CLIENT, 0);
        if (c->proxy != nullptr) pw_client_add_listener ((pw_client*) c->proxy, &c->hook, &events, c.get());
        clients[id] = std::move (c);
    }

    void addTable (uint32_t id, const spa_dict* props)
    {
        const auto name = text (props, "metadata.name");
        auto* t = name == "default" ? &defaults : name == "settings" ? &settings : nullptr;
        if (t == nullptr) return;
        drop (*t);
        t->values.clear();
        t->owner = this;
        t->hook = {};
        static const pw_metadata_events events = [] {
            pw_metadata_events e {};
            e.version = PW_VERSION_METADATA_EVENTS;
            e.property = [] (void* d, uint32_t subject, const char* key, const char*, const char* value)
            {
                auto& me = *(Table*) d;
                if (subject != 0) return 0;
                if (key == nullptr) me.values.clear();
                else if (value == nullptr) me.values.erase (key);
                else me.values[key] = value;
                me.owner->changed();
                return 0;
            };
            return e;
        }();
        t->proxy = (pw_proxy*) pw_registry_bind (registry, id, PW_TYPE_INTERFACE_Metadata, PW_VERSION_METADATA, 0);
        if (t->proxy != nullptr) pw_metadata_add_listener ((pw_metadata*) t->proxy, &t->hook, &events, t);
    }

    Node snapshot (const NodeObject& o) const
    {
        Node n = o.node;
        if (const auto c = clients.find (number (n.get ("client.id"))); c != clients.end())
            for (auto& p : c->second->props) n.props.insert (p);                                               // its own ones count
        for (auto& p : ports) if (p.second.node == n.id) n.ports.push_back (p.second.port);
        std::sort (n.ports.begin(), n.ports.end(), [] (auto& a, auto& b) { return a.index != b.index ? a.index < b.index : a.id < b.id; });
        return n;
    }

    //---- the virtual device --------------------------------------------------
    // A sink that leads nowhere, with an output for each channel that others can listen to. Its
    // volume counts there, so the volume keys work. It leads the clock only if there is nothing else.
    // It asks for the cycle that the engine runs with: while an output is changed there is no engine,
    // and the apps would go to their own, much longer one. Back from there, one that uses PipeWire
    // directly was never asked for sound again (6 of 24 changes with pw-play 1.0.5, now 0 of 170).
    void create()
    {
        if (core == nullptr) return;
        std::string positions;
        for (auto& c : channels) positions += (positions.empty() ? "[ " : ", ") + c;
        auto* props = pw_properties_new ("factory.name", "support.null-audio-sink",
                                         "node.name", deviceUid, "node.description", deviceName, "node.nick", deviceName,
                                         "media.class", "Audio/Sink", "device.icon-name", "vsc",
                                         "node.virtual", "true", "object.linger", "false",
                                         "monitor.channel-volumes", "true", "monitor.passthrough", "true",
                                         "priority.session", "10", "priority.driver", "1", nullptr);
        pw_properties_setf (props, "audio.channels", "%d", (int) channels.size());
        pw_properties_set (props, "audio.position", (positions + " ]").c_str());
        pw_properties_set (props, "node.latency", cycle.c_str());
        auto m = std::make_unique<Made>();
        m->owner = this;
        m->proxy = (pw_proxy*) pw_core_create_object (core, "adapter", PW_TYPE_INTERFACE_Node, PW_VERSION_NODE, &props->dict, 0);
        pw_properties_free (props);
        if (m->proxy == nullptr) return;
        static const pw_proxy_events events = [] {
            pw_proxy_events e {};
            e.version = PW_VERSION_PROXY_EVENTS;
            e.bound = [] (void* d, uint32_t id) { auto& me = *(Made*) d; me.id = id; pw_thread_loop_signal (me.owner->loop, false); };
            return e;
        }();
        pw_proxy_add_listener (m->proxy, &m->hook, &events, m.get());
        made.push_back (std::move (m));
    }

    // The apps go to the new one when the old one is gone: the default output has the same name.
    void dropOldDevices()
    {
        swapDue = false;
        while (made.size() > 1) { drop (*made.front()); made.erase (made.begin()); }
        changed();
    }

    //---- volumes of apps -----------------------------------------------------
    // What the app sets takes the place of the soft volumes, so they are set again then. Its mute
    // does not, but counts no more than its volumes do.
    // Whether the soft ones count cannot be seen: they are still reported when they no longer do. So
    // they are set again after everything that is not the answer to that, also if nothing seems to
    // have changed: an app may set the volume that it already has. Not without end, though, should
    // there ever be two answers.
    void applyGain (NodeObject& n, float gain, bool evenIfAlike)
    {
        auto want = n.node.volumes;
        for (auto& v : want) v *= gain;
        if (alike (want, n.node.soft) && n.softMute == n.node.mute)
        {
            if (! evenIfAlike) return;
            const auto now = std::chrono::steady_clock::now();
            if (now - n.repeatsSince > std::chrono::seconds (1)) { n.repeatsSince = now; n.repeats = 0; }
            if (++n.repeats > 20) return;
        }
        n.node.soft = want;                                   // so that it is not sent again before the answer
        n.softMute = n.node.mute;
        ++n.answersDue;
        writeVolumes (n.proxy, want, n.node.mute, true);
    }

    void dropWires();
    void letGo (uint32_t node);
};

//==============================================================================
struct Graph::Wires::Impl
{
    struct Wire { pw_proxy* proxy = nullptr; spa_hook hook {}; bool failed = false, passive = false; uint32_t from = 0; };
    std::map<std::pair<uint32_t, uint32_t>, std::unique_ptr<Wire>> wires;

    void clear() { for (auto& w : wires) Graph::Impl::drop (*w.second); wires.clear(); }
};

void Graph::Impl::dropWires() { for (auto* w : wires) w->clear(); }

// An app loses its connection: the session manager is about to give it other ports, for another
// device. Whoever only listens has to be gone by then. An app that uses PipeWire directly could
// otherwise stay silent for good (seen with pw-play 1.0.5, in one of 10 to 60 changes).
void Graph::Impl::letGo (uint32_t node)
{
    for (auto* w : wires)
        for (auto& p : w->wires)
            if (p.second->passive && p.second->from == node) { drop (*p.second); p.second->failed = true; }
}

Graph::Wires::Wires() : impl (std::make_unique<Impl>())
{
    auto& g = *Graph::get().impl;
    Graph::Impl::Lock lk (g);
    g.wires.insert (impl.get());
}

Graph::Wires::~Wires()
{
    auto& g = *Graph::get().impl;
    Graph::Impl::Lock lk (g);
    impl->clear();
    g.wires.erase (impl.get());
}

void Graph::Wires::set (const std::vector<std::pair<uint32_t, uint32_t>>& list, bool passive)
{
    auto& g = *Graph::get().impl;
    Graph::Impl::Lock lk (g);
    const std::set<std::pair<uint32_t, uint32_t>> want (list.begin(), list.end());
    for (auto w = impl->wires.begin(); w != impl->wires.end();)
        if (w->second->failed || want.count (w->first) == 0) { Graph::Impl::drop (*w->second); w = impl->wires.erase (w); }
        else ++w;
    if (g.core == nullptr) return;
    for (auto& p : want)
    {
        if (impl->wires.count (p) != 0) continue;
        auto* props = pw_properties_new ("object.linger", "false", "link.passive", passive ? "true" : "false", nullptr);
        pw_properties_setf (props, "link.output.port", "%u", p.first);
        pw_properties_setf (props, "link.input.port", "%u", p.second);
        auto w = std::make_unique<Impl::Wire>();
        w->passive = passive;
        if (const auto from = g.ports.find (p.first); from != g.ports.end()) w->from = from->second.node;
        w->proxy = (pw_proxy*) pw_core_create_object (g.core, "link-factory", PW_TYPE_INTERFACE_Link, PW_VERSION_LINK, &props->dict, 0);
        pw_properties_free (props);
        if (w->proxy == nullptr) continue;
        static const pw_proxy_events events = [] {
            pw_proxy_events e {};
            e.version = PW_VERSION_PROXY_EVENTS;
            e.error   = [] (void* d, int, int, const char*) { ((Impl::Wire*) d)->failed = true; };     // the port has just gone, say
            e.removed = [] (void* d) { ((Impl::Wire*) d)->failed = true; };
            return e;
        }();
        pw_proxy_add_listener (w->proxy, &w->hook, &events, w.get());
        impl->wires[p] = std::move (w);
    }
}

int Graph::Wires::count() const
{
    Graph::Impl::Lock lk (*Graph::get().impl);
    return (int) std::count_if (impl->wires.begin(), impl->wires.end(), [] (auto& w) { return ! w.second->failed; });
}

//==============================================================================
Graph& Graph::get() { static Graph g; return g; }
Graph::Graph() : impl (std::make_unique<Impl>()) {}
Graph::~Graph() = default;

bool Graph::connect()
{
    Impl::Lock lk (*impl);
    if (impl->core != nullptr) return true;
    impl->wanted = true;
    if (! impl->open()) { if (impl->context != nullptr) impl->after (impl->retryTimer, 1000); return false; }
    // First the list of what is there, then what each of them says about itself.
    return impl->roundTrip (2) && impl->roundTrip (2);
}

void Graph::disconnect()
{
    Impl::Lock lk (*impl);
    impl->wanted = false;
    impl->close();
}

std::vector<Node> Graph::nodes()
{
    Impl::Lock lk (*impl);
    std::vector<Node> v;
    for (auto& n : impl->nodes) v.push_back (impl->snapshot (*n.second));
    std::sort (v.begin(), v.end(), [] (auto& a, auto& b) { return a.serial < b.serial; });
    return v;
}

std::optional<Node> Graph::node (uint32_t serial)
{
    Impl::Lock lk (*impl);
    for (auto& n : impl->nodes) if (n.second->node.serial == serial) return impl->snapshot (*n.second);
    return {};
}

std::optional<Node> Graph::nodeNamed (const std::string& uid)
{
    Impl::Lock lk (*impl);
    const Impl::NodeObject* found = nullptr;
    for (auto& n : impl->nodes) if (n.second->node.uid() == uid && (found == nullptr || n.second->node.serial > found->node.serial)) found = n.second.get();
    if (found == nullptr) return {};
    return impl->snapshot (*found);
}

std::vector<Client> Graph::clients()
{
    Impl::Lock lk (*impl);
    std::vector<Client> v;
    for (auto& c : impl->clients) v.push_back ({ c.first, c.second->props });
    return v;
}

std::vector<Link> Graph::links()
{
    Impl::Lock lk (*impl);
    std::vector<Link> v;
    for (auto& l : impl->links) v.push_back (l.second);
    return v;
}

double Graph::rate()
{
    Impl::Lock lk (*impl);
    for (auto* key : { "clock.force-rate", "clock.rate" })
        if (auto i = impl->settings.values.find (key); i != impl->settings.values.end() && number (i->second) > 0) return number (i->second);
    return 48000;
}

int Graph::cycleSize()
{
    Impl::Lock lk (*impl);
    int size = 1024;                                          // PipeWire's own
    for (auto* key : { "clock.force-quantum", "clock.quantum" })
        if (auto i = impl->settings.values.find (key); i != impl->settings.values.end() && number (i->second) > 0) { size = (int) number (i->second); break; }
    int even = 64;
    while (even < size && even < 2048) even *= 2;             // PipeWire works with powers of two
    return even;
}

std::string Graph::version() { Impl::Lock lk (*impl); return impl->serverVersion; }

void Graph::makeDevice (const std::vector<std::string>& channels)
{
    Impl::Lock lk (*impl);
    if (impl->channels == channels) return;
    impl->channels = channels;
    if (impl->cycle.empty()) impl->cycle = std::to_string (cycleSize()) + "/" + std::to_string ((int) rate());
    remakeDevice();
}

void Graph::setCycle (int size, int rate)
{
    Impl::Lock lk (*impl);
    const auto wanted = std::to_string (size) + "/" + std::to_string (rate);
    if (impl->cycle == wanted) return;
    impl->cycle = wanted;
    if (! impl->channels.empty()) remakeDevice();
}

void Graph::remakeDevice()                                    // with the lock
{
    if (impl->core == nullptr) return;
    impl->create();
    // Whoever asks next wants to find it: with its channels, and with what the session manager sets.
    if (pw_thread_loop_in_thread (impl->loop)) return;
    for (int i = 0; i < 20 && impl->core != nullptr; ++i)
    {
        if (! impl->roundTrip (2)) return;
        size_t ready = 0;
        for (auto& p : impl->ports) if (! impl->made.empty() && p.second.node == impl->made.back()->id) ++ready;
        if (ready >= 2 * impl->channels.size()) return;
        timespec until {};
        pw_thread_loop_get_time (impl->loop, &until, 50 * SPA_NSEC_PER_MSEC);
        pw_thread_loop_timed_wait_full (impl->loop, &until);
    }
}

std::vector<Node> Graph::device()
{
    Impl::Lock lk (*impl);
    std::vector<Node> v;
    for (auto m = impl->made.rbegin(); m != impl->made.rend(); ++m)
        if (auto n = impl->nodes.find ((*m)->id); n != impl->nodes.end()) v.push_back (impl->snapshot (*n->second));
    return v;
}

Graph::Volume Graph::deviceVolume() { Impl::Lock lk (*impl); return impl->deviceVolume; }

void Graph::setDeviceVolume (const Volume& v)
{
    Impl::Lock lk (*impl);
    impl->deviceVolume = v;
    if (! impl->made.empty())
        if (auto n = impl->nodes.find (impl->made.back()->id); n != impl->nodes.end()) writeVolumes (n->second->proxy, Impl::sized (v.channels), v.mute, false);
}

std::string Graph::defaultOutput()
{
    Impl::Lock lk (*impl);
    return nameIn (impl->defaults.values["default.audio.sink"]);
}

std::string Graph::chosenOutput()
{
    Impl::Lock lk (*impl);
    return nameIn (impl->defaults.values["default.configured.audio.sink"]);
}

bool Graph::setDefaultOutput (const std::string& uid)
{
    Impl::Lock lk (*impl);
    if (impl->defaults.proxy == nullptr || uid.empty() || uid.find_first_of ("\"\\") != std::string::npos) return false;
    pw_metadata_set_property ((pw_metadata*) impl->defaults.proxy, 0, "default.configured.audio.sink", "Spa:String:JSON", ("{ \"name\": \"" + uid + "\" }").c_str());
    return true;
}

void Graph::setGain (uint32_t id, float gain)
{
    Impl::Lock lk (*impl);
    const auto n = impl->nodes.find (id);
    if (n == impl->nodes.end()) return;
    auto& o = *n->second;
    if (std::fabs (gain - 1.0f) < 1e-4f)
    {
        if (impl->gains.erase (id) != 0) { writeVolumes (o.proxy, o.node.volumes, o.node.mute, false); o.node.soft.clear(); }
        return;
    }
    const bool first = impl->gains.count (id) == 0;           // it may still have those of a VSC before this one
    impl->gains[id] = gain;
    if (! o.node.volumes.empty()) impl->applyGain (o, gain, first);
}

std::shared_ptr<void> Graph::listen (std::function<void()> call)
{
    auto l = std::make_shared<Impl::Listener>();
    l->call = std::move (call);
    auto* g = impl.get();
    { Impl::Lock lk (*g); g->listeners.push_back (l); }
    // Once this is gone, it is not called any more: the lock waits for a call that is running.
    return std::shared_ptr<void> (l.get(), [g, l] (void*)
    {
        Impl::Lock lk (*g);
        l->call = nullptr;
        g->listeners.erase (std::remove (g->listeners.begin(), g->listeners.end(), l), g->listeners.end());
    });
}
}
