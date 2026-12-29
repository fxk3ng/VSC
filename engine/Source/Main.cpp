#include <juce_gui_basics/juce_gui_basics.h>
#include "AudioEngine.h"
#include "ControlServer.h"
#include "ControlsView.h"
#include "Platform.h"
#include "SystemAudio.h"
#include <cstdlib>
#include <thread>
#if JUCE_LINUX
 #include "linux/Session.h"
#endif

#ifndef VSC_CONTROL_PORT
 #define VSC_CONTROL_PORT 8777
#endif
#ifndef VSC_WEBUI_DIR
 #define VSC_WEBUI_DIR ""
#endif

// Resolve the static web UI directory. Prefer the copy bundled inside the app
// (platform::resource) so the app is self-contained and runs on any machine;
// fall back to the compile-time dev path (VSC_WEBUI_DIR) when running from a build
// tree without a bundled copy.
static juce::String resolveWebuiDir()
{
    const auto bundled = platform::resource ("webui");
    if (bundled.isDirectory() && bundled.getChildFile ("index.html").existsAsFile())
        return bundled.getFullPathName();
    return juce::String (VSC_WEBUI_DIR);
}

// Test hooks, used by tests/server_integration.py: another port, and no audio
// device, tap or system setting is touched.
static bool testWithoutAudio() { return std::getenv ("VSC_TEST_NO_AUDIO") != nullptr; }
static int controlPort()
{
    if (auto* p = std::getenv ("VSC_TEST_PORT")) return juce::String (p).getIntValue();
    return VSC_CONTROL_PORT;
}

//==============================================================================
class VSCApplication : public juce::JUCEApplication
{
public:
    const juce::String getApplicationName() override    { return "VSC Engine"; }
    const juce::String getApplicationVersion() override { return VSC_VERSION; }
   #if JUCE_LINUX
    bool moreThanOneInstanceAllowed() override          { return true; }          // see linux/Session.h
   #else
    bool moreThanOneInstanceAllowed() override          { return testWithoutAudio(); }
   #endif

    // The first question to the sound service of macOS can take minutes if the service is
    // stuck. So it is asked beside the main thread: VSC can say what it is waiting for,
    // and can be quit. The thread is left alone then, nothing can wake it.
    void initialise (const juce::String& commandLine) override
    {
       #if JUCE_LINUX
        if (session.isForAnother (commandLine, controlPort(), testWithoutAudio())) { quit(); return; }
       #else
        juce::ignoreUnused (commandLine);
       #endif
        std::thread ([]
        {
            systemaudio::devices();
            juce::MessageManager::callAsync ([] { if (auto* a = self()) a->begin(); });
        }).detach();

        juce::Timer::callAfterDelay (5000, []
        {
            if (auto* a = self(); a != nullptr && a->engine == nullptr && hasDisplay())
                a->waiting = std::make_unique<WaitingWindow> (a->getApplicationName());
        });
    }

    void shutdown() override
    {
        portTimer.stopTimer();
        waiting = nullptr;
        mainWindow = nullptr;
        if (server) server->stop();
        if (engine) engine->stop();
        server = nullptr;
        engine = nullptr;
    }

    void systemRequestedQuit() override { quit(); }

private:
    // On Linux VSC also runs without one, on a computer that is used from elsewhere.
    static bool hasDisplay() { return ! juce::Desktop::getInstance().getDisplays().displays.isEmpty(); }
    void showWindow()
    {
        if (mainWindow == nullptr) return;
        mainWindow->setMinimised (false);
        mainWindow->toFront (true);
    }

    static VSCApplication* self() { return dynamic_cast<VSCApplication*> (juce::JUCEApplicationBase::getInstance()); }

    void begin()
    {
        waiting = nullptr;
        engine = std::make_unique<AudioEngine>();
        if (! testWithoutAudio())
            engine->start();   // picks a default output; non-fatal on failure

        server = std::make_unique<ControlServer> (*engine, controlPort(), resolveWebuiDir());
        server->onWindow = [] (bool show) { juce::MessageManager::callAsync ([show] { if (auto* a = self()) { if (show) a->showWindow(); else quit(); } }); };
        server->start();
        portTimer.startTimer (1000);

        if (hasDisplay()) mainWindow = std::make_unique<MainWindow> (getApplicationName(), *engine, *server);
        else juce::Logger::writeToLog ("There is no display. The controls are at " + server->getLocalUrl());
        engine->getPlugins().restore();   // last, because a plugin can take its time
    }

    // Shown while the sound service does not answer.
    class WaitingWindow : public juce::DocumentWindow
    {
    public:
        explicit WaitingWindow (juce::String name)
            : DocumentWindow (name, ControlsView::background(), DocumentWindow::minimiseButton | DocumentWindow::closeButton)
        {
           #if JUCE_MAC
            const juce::String service ("the sound service of macOS"), restart ("your Mac");
           #else
            const juce::String service ("PipeWire, the sound service of Linux"), restart ("the computer");
           #endif
            text.setText ("Waiting for " + service + ".\n\n"
                          "VSC starts by itself as soon as it answers. "
                          "If that takes longer than a minute, restart " + restart + ".", juce::dontSendNotification);
            text.setFont (juce::FontOptions (15.0f));
            text.setJustificationType (juce::Justification::centredLeft);
            text.setColour (juce::Label::textColourId, juce::Colours::white);
            text.setBorderSize (juce::BorderSize<int> (24));
            text.setSize (440, 160);
            setUsingNativeTitleBar (true);
            setContentNonOwned (&text, true);
            centreWithSize (getWidth(), getHeight());
            setVisible (true);
        }

        void closeButtonPressed() override { juce::JUCEApplicationBase::quit(); }

    private:
        juce::Label text;
    };

    class MainWindow : public juce::DocumentWindow
    {
    public:
        MainWindow (juce::String name, AudioEngine& e, ControlServer& s)
            : DocumentWindow (name, ControlsView::background(), DocumentWindow::allButtons)
        {
            setUsingNativeTitleBar (true);
            setContentOwned (new ControlsView (e, s), false);
            setResizable (true, false);
            setResizeLimits (420, 480, 10000, 10000);
            auto area = juce::Rectangle<int> (1280, 940);
            if (auto* d = juce::Desktop::getInstance().getDisplays().getPrimaryDisplay())
                area = area.constrainedWithin (d->userArea.withZeroOrigin().reduced (20));
            centreWithSize (area.getWidth(), area.getHeight());
            setVisible (true);
           #if JUCE_LINUX
            if (const auto icon = juce::ImageFileFormat::loadFrom (platform::resource ("vsc.png")); icon.isValid() && getPeer() != nullptr) getPeer()->setIcon (icon);
           #endif
        }

        // All sound of the computer may be running through us, so closing the window
        // must not end that. It goes to the Dock, or where the desktop keeps minimised
        // ones; Cmd-Q quits, on Linux Ctrl-Q or the button in the settings.
        void closeButtonPressed() override { setMinimised (true); }
    };

   #if JUCE_LINUX
    Session session;
   #endif
    std::unique_ptr<WaitingWindow> waiting;
    std::unique_ptr<AudioEngine> engine;
    std::unique_ptr<ControlServer> server;
    std::unique_ptr<MainWindow> mainWindow;
    juce::TimedCallback portTimer { [this] { if (server != nullptr) server->retryIfNotListening(); } };     // while another program has the port. Also without a window
};

START_JUCE_APPLICATION (VSCApplication)
