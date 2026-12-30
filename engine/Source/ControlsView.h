#pragma once
#include <juce_gui_extra/juce_gui_extra.h>
#include "AudioEngine.h"
#include "ControlServer.h"
#include "Platform.h"

// The content of the app window: the web interface in the web view of the system, from
// the same local address that browsers and paired devices use. Until the page is
// there, or if it cannot be, the window says what is going on. On Linux the web view
// (WebKitGTK) may be missing; then a browser takes its place.
class ControlsView : public juce::Component,
                     private juce::Timer
{
public:
    ControlsView (AudioEngine& e, ControlServer& s) : engine (e), server (s), page (*this)
    {
        addAndMakeVisible (page);
        setOpaque (true);
        timerCallback();
       #if JUCE_LINUX
        startTimer (250);                 // also looks whether it can be seen
       #else
        startTimer (1000);
       #endif
    }

    // Beside the visible area until the page is drawn, so that no white page flashes up. And a
    // little narrower there: on Linux the page only follows when its size changes, too.
    void resized() override { page.setBounds (loaded ? getLocalBounds() : getLocalBounds().withX (getWidth()).withTrimmedRight (1)); }

    void paint (juce::Graphics& g) override
    {
        g.fillAll (background());
        if (loaded) return;
        g.setColour (juce::Colours::lightgrey);
        g.setFont (juce::Font (juce::FontOptions().withHeight (16.0f)));
        g.drawFittedText (message, getLocalBounds().reduced (40), juce::Justification::centred, 6);
    }

    void mouseUp (const juce::MouseEvent&) override { if (! platform::hasWebView()) Page::openOutside (server.getLocalUrl()); }

    static juce::Colour background() { return juce::Colour (0xff17181a); }

private:
    struct Page : juce::WebBrowserComponent
    {
        explicit Page (ControlsView& v)
            : WebBrowserComponent (Options().withKeepPageLoadedWhenBrowserIsHidden()), view (v) {}

        // Only the interface itself is shown here. Links to System Settings and to
        // websites open where they belong.
        bool pageAboutToLoad (const juce::String& url) override
        {
            if (url == "about:blank" || url.startsWith (view.server.getLocalUrl() + "/")) return true;
            openOutside (url);
            return false;
        }
        void newWindowAttemptingToLoad (const juce::String& url) override { openOutside (url); }
        void pageFinishedLoading (const juce::String& url) override
        {
            if (url != "about:blank") view.pageLoaded();
        }
        bool pageLoadHadNetworkError (const juce::String& error) override { view.pageFailed (error); return false; }

        static void openOutside (const juce::String& url)
        {
            if (url.startsWith ("http://") || url.startsWith ("https://") || url.startsWith ("x-apple.systempreferences:"))
                juce::Process::openDocument (url, {});
        }
        ControlsView& view;
    };

    void timerCallback() override
    {
       #if JUCE_LINUX
        const auto* peer = getPeer();
        if (const bool now = isShowing() && peer != nullptr && ! peer->isMinimised(); loaded && now != seen) { seen = now; page.evaluateJavascript (platform::saySeen (seen)); }
       #endif
        if (loaded) return;
        if (! server.isListening())
        {
            requested = false;
            show ("Controls are not available: port " + juce::String (server.getPort())
                  + " is used by another program. Trying again.\n\nAudio: " + engine.getStatusText());
        }
        else if (! requested)
        {
            requested = true;
            if (! platform::hasWebView())
            {
                Page::openOutside (server.getLocalUrl());
                show ("The controls are open in your browser. Click here to open them again:\n" + server.getLocalUrl()
                      + "\n\nTo have them in this window, install WebKitGTK (libwebkit2gtk-4.1).");
                return;
            }
            page.goToURL (server.getLocalUrl() + "/?window");
        }
    }

    void pageLoaded() { loaded = true; seen = true; resized(); repaint(); }
    void pageFailed (const juce::String& error)
    {
        if (loaded) return;             // a link that opened outside also ends up here
        requested = false;
        show ("The controls could not be loaded: " + error + "\nTrying again.\n\nAudio: " + engine.getStatusText());
    }
    void show (const juce::String& m) { if (m != message) { message = m; repaint(); } }

    AudioEngine& engine;
    ControlServer& server;
    bool requested = false, loaded = false;
    [[maybe_unused]] bool seen = true;
    juce::String message;
    Page page;
};
