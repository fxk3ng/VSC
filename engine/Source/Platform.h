#pragma once

#include <cstdlib>
#include <juce_core/juce_core.h>

//==============================================================================
// Small things that differ between a Mac and Linux. What needs more than that is in
// the folders mac and linux, behind one header for both.
//==============================================================================
namespace platform
{
   #if JUCE_MAC
    constexpr const char* key = "mac";                        // for the web interface
    constexpr const char* computer = "Mac";                   // "on the ..."
   #else
    constexpr const char* key = "linux";
    constexpr const char* computer = "computer";
   #endif

    inline juce::File program()
    {
       #if JUCE_MAC
        return juce::File::getSpecialLocation (juce::File::currentExecutableFile);
       #else
        return juce::File ("/proc/self/exe").getLinkedTarget();              // JUCE goes by the name it was started with
       #endif
    }

    // What comes with VSC. On a Mac it is inside the app, on Linux next to the program, which
    // has a folder of its own.
    inline juce::File resource (const juce::String& name)
    {
       #if JUCE_MAC
        return juce::File::getSpecialLocation (juce::File::currentApplicationFile).getChildFile ("Contents/Resources").getChildFile (name);
       #else
        return program().getSiblingFile (name);
       #endif
    }

    inline juce::File outputGuard() { return program().getSiblingFile ("vsc-output-guard"); }

    inline juce::File pluginCheck()
    {
       #if JUCE_MAC
        return program().getParentDirectory().getSiblingFile ("Helpers").getChildFile ("vsc-plugin-check");
       #else
        return program().getSiblingFile ("vsc-plugin-check");
       #endif
    }

    // A web page inside of a window needs WebKit. On Linux it is a package of its own.
    inline bool hasWebView()
    {
       #if JUCE_MAC
        return true;
       #else
        static const bool there = [] { juce::DynamicLibrary l; return l.open ("libwebkit2gtk-4.1.so.0") || l.open ("libwebkit2gtk-4.0.so.37"); }();
        return there;
       #endif
    }

    // A page rests while it cannot be seen: it asks for nothing then. WebKitGTK inside of a window of
    // ours does not notice, so it is told. For evaluateJavascript().
    inline juce::String saySeen (bool seen)
    {
        return juce::String ("Object.defineProperty(document,'hidden',{configurable:true,get:()=>") + (seen ? "false" : "true")
               + "});document.dispatchEvent(new Event('visibilitychange'))";
    }

    // ~/Library/Application Support/VSC, or ~/.config/VSC.
    inline juce::File settingsFolder()
    {
       #if JUCE_MAC
        return juce::File::getSpecialLocation (juce::File::userApplicationDataDirectory).getChildFile ("Application Support").getChildFile ("VSC");
       #else
        const char* const config = std::getenv ("XDG_CONFIG_HOME");           // JUCE does not look at it
        return (config != nullptr && config[0] == '/' ? juce::File (juce::String::fromUTF8 (config))
                                                      : juce::File::getSpecialLocation (juce::File::userHomeDirectory).getChildFile (".config")).getChildFile ("VSC");
       #endif
    }
}
