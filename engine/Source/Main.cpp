#include <juce_gui_basics/juce_gui_basics.h>
#include "AudioEngine.h"
#include "ControlServer.h"
#include "ControlsView.h"
#include "CoreAudioUtil.h"
#include <cstdlib>
#include <thread>

#ifndef VSC_CONTROL_PORT
 #define VSC_CONTROL_PORT 8777
#endif
#ifndef VSC_WEBUI_DIR
 #define VSC_WEBUI_DIR ""
#endif

// Resolve the static web UI directory. Prefer the copy bundled inside the app
// (Contents/Resources/webui) so the app is self-contained and runs on any machine;
// fall back to the compile-time dev path (VSC_WEBUI_DIR) when running from a build
// tree without a bundled copy.
static juce::String resolveWebuiDir()
{
    auto appFile = juce::File::getSpecialLocation (juce::File::currentApplicationFile);
   #if JUCE_MAC
    auto bundled = appFile.getChildFile ("Contents/Resources/webui");
   #else
    auto bundled = appFile.getParentDirectory().getChildFile ("webui");
   #endif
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
    bool moreThanOneInstanceAllowed() override          { return testWithoutAudio(); }

    // The first question to the sound service of macOS can take minutes if the service is
    // stuck. So it is asked beside the main thread: VSC can say what it is waiting for,
    // and can be quit. The thread is left alone then, nothing can wake it.
    void initialise (const juce::String&) override
    {
        std::thread ([]
        {
            coreaudio::devices();
            juce::MessageManager::callAsync ([] { if (auto* a = self()) a->begin(); });
        }).detach();

        juce::Timer::callAfterDelay (5000, []
        {
            if (auto* a = self(); a != nullptr && a->engine == nullptr)
                a->waiting = std::make_unique<WaitingWindow> (a->getApplicationName());
        });
    }

    void shutdown() override
    {
        waiting = nullptr;
        mainWindow = nullptr;
        if (server) server->stop();
        if (engine) engine->stop();
        server = nullptr;
        engine = nullptr;
    }

    void systemRequestedQuit() override { quit(); }

private:
    static VSCApplication* self() { return dynamic_cast<VSCApplication*> (juce::JUCEApplicationBase::getInstance()); }

    void begin()
    {
        waiting = nullptr;
        engine = std::make_unique<AudioEngine>();
        if (! testWithoutAudio())
            engine->start();   // picks a default output; non-fatal on failure

        server = std::make_unique<ControlServer> (*engine, controlPort(), resolveWebuiDir());
        server->start();

        mainWindow = std::make_unique<MainWindow> (getApplicationName(), *engine, *server);
        engine->getPlugins().restore();   // last, because a plugin can take its time
    }

    // Shown while the sound service of macOS does not answer.
    class WaitingWindow : public juce::DocumentWindow
    {
    public:
        explicit WaitingWindow (juce::String name)
            : DocumentWindow (name, ControlsView::background(), DocumentWindow::minimiseButton | DocumentWindow::closeButton)
        {
            text.setText ("Waiting for the sound service of macOS.\n\n"
                          "VSC starts by itself as soon as it answers. "
                          "If that takes longer than a minute, restart your Mac.", juce::dontSendNotification);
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
        }

        // All sound of the Mac may be running through us, so closing the window
        // must not end that. It goes to the Dock; Cmd-Q quits.
        void closeButtonPressed() override { setMinimised (true); }
    };

    std::unique_ptr<WaitingWindow> waiting;
    std::unique_ptr<AudioEngine> engine;
    std::unique_ptr<ControlServer> server;
    std::unique_ptr<MainWindow> mainWindow;
};

START_JUCE_APPLICATION (VSCApplication)
