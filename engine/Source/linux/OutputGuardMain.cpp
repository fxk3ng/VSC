// vsc-output-guard <uid of the virtual device> <note file>
// See OutputGuard.h. Waits until the engine is gone, however that happened. Its virtual device
// is gone then, too, and the apps play on the output that was there before. But a stream that
// the app mixer has turned down (linux/AppMixer.cpp) would stay as quiet as it was, for as long
// as the app plays. This leaves the volume to the app and the system again.
#include <csignal>
#include <iostream>
#include <map>
#include <memory>
#include <string>
#include <cstring>

#include <pipewire/pipewire.h>
#include <spa/param/audio/raw.h>
#include <spa/param/props.h>
#include <spa/pod/builder.h>
#include <spa/pod/iter.h>

namespace
{
    struct Stream { pw_node* node = nullptr; spa_hook hook {}; };
    pw_main_loop* loop = nullptr;
    pw_core* core = nullptr;
    pw_registry* registry = nullptr;
    std::map<uint32_t, std::unique_ptr<Stream>> streams;
    int rounds = 0;

    // Soft volumes last until somebody sets the others: so set those to what they are.
    void onParam (void* d, int, uint32_t what, uint32_t, uint32_t, const spa_pod* pod)
    {
        if (what != SPA_PARAM_Props || pod == nullptr) return;
        float own[SPA_AUDIO_MAX_CHANNELS], soft[SPA_AUDIO_MAX_CHANNELS];
        uint32_t owns = 0, softs = 0;
        spa_pod_prop* p = nullptr;
        const auto* object = (const spa_pod_object*) pod;
        SPA_POD_OBJECT_FOREACH (object, p)
        {
            if (p->key == SPA_PROP_channelVolumes) owns  = spa_pod_copy_array (&p->value, SPA_TYPE_Float, own, SPA_AUDIO_MAX_CHANNELS);
            if (p->key == SPA_PROP_softVolumes)    softs = spa_pod_copy_array (&p->value, SPA_TYPE_Float, soft, SPA_AUDIO_MAX_CHANNELS);
        }
        if (owns == 0 || owns != softs || std::memcmp (own, soft, owns * sizeof (float)) == 0) return;
        uint8_t space[1024];
        spa_pod_builder b;
        spa_pod_builder_init (&b, space, sizeof (space));
        spa_pod_frame f;
        spa_pod_builder_push_object (&b, &f, SPA_TYPE_OBJECT_Props, SPA_PARAM_Props);
        spa_pod_builder_prop (&b, SPA_PROP_channelVolumes, 0);
        spa_pod_builder_array (&b, sizeof (float), SPA_TYPE_Float, owns, own);
        pw_node_set_param (((Stream*) d)->node, SPA_PARAM_Props, 0, (spa_pod*) spa_pod_builder_pop (&b, &f));
    }

    void onGlobal (void*, uint32_t id, uint32_t, const char* type, uint32_t, const spa_dict* props)
    {
        const char* c = props != nullptr ? spa_dict_lookup (props, "media.class") : nullptr;
        if (std::strcmp (type, PW_TYPE_INTERFACE_Node) != 0 || c == nullptr || std::strcmp (c, "Stream/Output/Audio") != 0) return;
        static const pw_node_events events = [] { pw_node_events e {}; e.version = PW_VERSION_NODE_EVENTS; e.param = onParam; return e; }();
        auto s = std::make_unique<Stream>();
        s->node = (pw_node*) pw_registry_bind (registry, id, PW_TYPE_INTERFACE_Node, PW_VERSION_NODE, 0);
        if (s->node == nullptr) return;
        pw_node_add_listener (s->node, &s->hook, &events, s.get());
        pw_node_enum_params (s->node, 0, SPA_PARAM_Props, 0, 1, nullptr);
        streams[id] = std::move (s);
    }

    // The list, the volumes, and what has been set: three times there and back.
    void onDone (void*, uint32_t id, int)
    {
        if (id != PW_ID_CORE) return;
        if (++rounds < 3) pw_core_sync (core, PW_ID_CORE, 0);
        else pw_main_loop_quit (loop);
    }
    void onError (void*, uint32_t id, int, int, const char*) { if (id == PW_ID_CORE) pw_main_loop_quit (loop); }
}

int main (int argc, char** argv)
{
    if (argc < 3) return 2;
    for (int s : { SIGHUP, SIGINT, SIGTERM }) std::signal (s, SIG_IGN);   // sent to the engine, too
    for (std::string line; std::getline (std::cin, line);) {}

    pw_init (nullptr, nullptr);
    loop = pw_main_loop_new (nullptr);
    auto* context = loop != nullptr ? pw_context_new (pw_main_loop_get_loop (loop), nullptr, 0) : nullptr;
    core = context != nullptr ? pw_context_connect (context, nullptr, 0) : nullptr;
    if (core == nullptr) return 0;                            // PipeWire is gone, and with it all of this
    static const pw_core_events coreEvents = [] { pw_core_events e {}; e.version = PW_VERSION_CORE_EVENTS; e.done = onDone; e.error = onError; return e; }();
    static const pw_registry_events registryEvents = [] { pw_registry_events e {}; e.version = PW_VERSION_REGISTRY_EVENTS; e.global = onGlobal; return e; }();
    spa_hook coreHook {}, registryHook {};
    pw_core_add_listener (core, &coreHook, &coreEvents, nullptr);
    registry = pw_core_get_registry (core, PW_VERSION_REGISTRY, 0);
    pw_registry_add_listener (registry, &registryHook, &registryEvents, nullptr);
    pw_core_sync (core, PW_ID_CORE, 0);
    pw_main_loop_run (loop);
    return 0;
}
