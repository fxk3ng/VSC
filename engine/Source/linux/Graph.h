#pragma once

#include <cstdint>
#include <functional>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <vector>

//==============================================================================
// Graph: what PipeWire has right now, and the few things that VSC changes in it.
//
// PipeWire keeps a graph of nodes (devices, and the streams of the apps) whose ports are
// connected by links. Everything in one connected part of it runs in the same cycle, from
// the clock of the device that is played on. So, unlike on a Mac,
//   - the virtual device needs no driver: it is a node that VSC makes, and it is gone when VSC is,
//   - nothing has to be kept in step (ClockLock.h), and the way through VSC adds no latency
//     of its own: the engine reads, calculates and writes within the cycle of the output.
//
// One connection of its own thread for all of VSC. The sound itself runs elsewhere, see
// SoundDevice.h. Everything here can be called from any thread, except the audio thread.
//==============================================================================
namespace pipewire
{
    struct Port
    {
        uint32_t id = 0;
        int index = 0;
        bool output = false, monitor = false;
        std::string name, channel;                            // "playback_FL"; "FL", "AUX3", ...
    };

    struct Node
    {
        uint32_t id = 0, serial = 0;                          // the serial number is never used again
        bool running = false;
        std::map<std::string, std::string> props;             // its own, and those of the client it belongs to
        std::vector<Port> ports;                              // in their order

        // Devices: the sample rates, all from the first to the last one if it says so.
        std::vector<int> rates;
        bool anyRate = false;

        // Streams of apps, and the virtual device.
        std::vector<float> volumes, soft;                     // soft: what VSC may have set
        bool mute = false;

        std::string get (const char* key) const { const auto i = props.find (key); return i != props.end() ? i->second : std::string(); }
        std::string uid() const { return get ("node.name"); }
        std::string name() const;
        bool is (const char* mediaClass) const { return get ("media.class") == mediaClass; }
        std::vector<Port> side (bool output, bool monitor = false) const;
        std::vector<Port> heard() const;                      // what is recorded from a device: a microphone, or the virtual device
        bool plays (int rate) const;
    };

    // A program that is connected, whether it plays or not.
    struct Client { uint32_t id = 0; std::map<std::string, std::string> props; };

    struct Link { uint32_t id = 0, outNode = 0, outPort = 0, inNode = 0, inPort = 0; };

    class Graph
    {
    public:
        static Graph& get();
        ~Graph();

        // Connects if it is not yet, and waits a moment until the first list is there. If PipeWire
        // is not running, or is started again, it comes back by itself.
        bool connect();
        void disconnect();                                    // the virtual device goes with it

        std::vector<Node> nodes();
        std::optional<Node> node (uint32_t serial);
        std::optional<Node> nodeNamed (const std::string& uid);
        std::vector<Client> clients();
        std::vector<Link> links();
        double rate();                                        // of the graph, as it is set
        int cycleSize();                                      // samples that everything works with at a time, unless someone asks for less
        std::string version();                                // of the PipeWire that is running

        // The virtual device, with one name of a loudspeaker for each channel, as PipeWire has
        // them. They cannot be changed later: then a new device takes the place of the old one,
        // as soon as it is ready. It keeps its volume.
        static constexpr const char* deviceUid = "vsc_16ch";
        static constexpr const char* deviceName = "VSC 16ch";
        static constexpr int deviceChannels = 16;
        void makeDevice (const std::vector<std::string>& channels);
        void setCycle (int size, int rate);                   // what the engine runs with; the same applies
        std::vector<Node> device();                           // two for the moment of a change, the new one first

        struct Volume { std::vector<float> channels; bool mute = false; };
        Volume deviceVolume();
        void setDeviceVolume (const Volume&);                 // for the next one, too

        // The output that the system has chosen, and the one to be chosen.
        std::string defaultOutput();
        std::string chosenOutput();                           // as the user has set it, also if it is not there
        bool setDefaultOutput (const std::string& uid);

        // The volume of a stream: `gain` times what the app and the system have set. 1 leaves it
        // to them again. The session manager does not save it.
        void setGain (uint32_t nodeId, float gain);

        // Links that are kept for as long as this lives: from output port to input port.
        class Wires
        {
        public:
            Wires();
            ~Wires();
            void set (const std::vector<std::pair<uint32_t, uint32_t>>&, bool passive = false);
            int count() const;                                // of those that PipeWire has made
            struct Impl;
        private:
            std::unique_ptr<Impl> impl;
        };

        // Called on the thread of this connection, a few milliseconds after something has changed.
        // It must not wait for anything. Until the returned object is gone.
        std::shared_ptr<void> listen (std::function<void()>);

    private:
        Graph();
        void remakeDevice();
        struct Impl;
        std::unique_ptr<Impl> impl;
        friend class Wires;
    };
}
