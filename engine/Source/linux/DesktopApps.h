#pragma once

#include <map>
#include <string>

//==============================================================================
// Which app is behind a stream or a player: its name and icon as in the menu of the desktop.
//==============================================================================
namespace desktopapps
{
    struct App
    {
        std::string id;                                       // the name of its desktop file, or what comes closest. For a
                                                              // browser always the same, however it was installed
        std::string name;
        std::string icon;                                     // the file: PNG or SVG
        bool isBrowser = false;
    };

    // From the properties that PipeWire has of a stream and its program. Any thread; it remembers.
    App identify (const std::map<std::string, std::string>& props);
}
