#pragma once

#include <functional>
#include <memory>
#include <juce_core/juce_core.h>

//==============================================================================
// The icon in the menu bar, and the panel it opens: a page of the web interface
// (webui/src/Menu.tsx) that says how high it is. While it is there, VSC goes on without a
// window. All of this runs on the message thread.
//   Mac: mac/MenuBar.mm. Linux: linux/MenuBar.cpp, if the desktop has a place for such icons.
//==============================================================================
class MenuBar
{
public:
    // openWindow: instead of the panel, if the page cannot be shown.
    MenuBar (juce::String url, std::function<bool()> canLoad, std::function<void()> openWindow);
    ~MenuBar();

    bool isThere() const;                 // else a closed window could not be brought back
    void open (bool more = false);       // more: also the devices and the format, as after a click with the Option key held
    void close();
    void setHeight (int, bool more);      // of what is in the panel, and which of the two that is: the Option key changes it there, too
    void setMuted (bool);                 // the icon shows it

    // An app without a window is not in the Dock either.
    static void setInDock (bool);
    // Runs `then` once the window is not in full screen any more: hidden there, it would leave an empty screen behind.
    static void leaveFullScreen (void* nativeWindow, std::function<void()> then);
    // The user opens VSC while it is running.
    static void onReopen (std::function<void()>);

private:
    struct Pimpl;
    std::unique_ptr<Pimpl> pimpl;
    JUCE_DECLARE_NON_COPYABLE (MenuBar)
};
