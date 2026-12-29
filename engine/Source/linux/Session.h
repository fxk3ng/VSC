#pragma once

#include <csignal>
#include <unistd.h>
#include <juce_events/juce_events.h>

//==============================================================================
// Session: starting, a second start, and the end.
//
// A second start brings the window of the first one to the front; JUCE cannot do that on
// Linux. "vsc --quit" ends the one that is running. The end of the desktop session is a
// SIGTERM, and then everything has to be left in order, as when the user quits.
//==============================================================================
class Session
{
public:
    // True if there is nothing more to do here.
    bool isForAnother (const juce::String& commandLine, int port, bool alone)
    {
        listenForEnd();
        const bool quit = commandLine.contains ("--quit");
        if (alone) return quit;
        const bool first = lock.enter (0);
        if (! first) ask (port, quit ? "quit" : "show");
        return quit || ! first;
    }

    ~Session()
    {
        if (pipeFd[0] < 0) return;
        std::signal (SIGTERM, SIG_DFL);
        juce::LinuxEventLoop::unregisterFdCallback (pipeFd[0]);
    }

private:
    static void ask (int port, const juce::String& what)
    {
        // By hand: juce::URL sends a line end too many before the text, and the other one cannot read it.
        const auto text = "{\"do\":\"" + what + "\"}";
        const auto request = "POST /api/window HTTP/1.1\r\nHost: 127.0.0.1:" + juce::String (port) + "\r\nContent-Type: application/json\r\nContent-Length: "
                             + juce::String (text.length()) + "\r\nConnection: close\r\n\r\n" + text;
        juce::StreamingSocket s;
        if (! s.connect ("127.0.0.1", port, 3000)) return;
        s.write (request.toRawUTF8(), request.length());
        char answer[256];
        while (s.waitUntilReady (true, 3000) == 1 && s.read (answer, sizeof (answer), false) > 0) {}
    }

    void listenForEnd()
    {
        if (::pipe (pipeFd) != 0) { pipeFd[0] = pipeFd[1] = -1; return; }
        juce::LinuxEventLoop::registerFdCallback (pipeFd[0], [] (int fd) { char c; if (::read (fd, &c, 1) > 0) juce::JUCEApplicationBase::quit(); });
        std::signal (SIGTERM, [] (int) { const char c = 0; if (::write (pipeFd[1], &c, 1) < 0) {} });
    }

    juce::InterProcessLock lock { "vsc-engine-" + juce::String ((int) ::getuid()) };
    inline static int pipeFd[2] { -1, -1 };
};
