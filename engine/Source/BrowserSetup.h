#pragma once

#include <string>
#include <vector>

//==============================================================================
// BrowserSetup — helps to install the VSC browser extension.
//
// No browser lets an app install an extension by itself. Chrome accepts
// only its Web Store or a folder that the user adds on the extensions page; such a
// folder stays installed for as long as it exists. Firefox keeps an add-on only if
// Mozilla has signed it. So this puts the files into a folder that stays, and opens
// the page and the folder; the last step is the user's.
//==============================================================================
namespace browsersetup
{
    struct Browser
    {
        std::string key, name;                                // key: as the extension names it
        std::string bundleId;                                 // on Linux the name of its desktop file
        std::string inMixer;                                  // how its bundle ID in the app mixer begins
    };
    const std::vector<Browser>& known();
    bool isInstalled (const std::string& bundleId);

    // Both return at once. An empty url opens nothing.
    void openIn (const std::string& bundleId, const std::string& urlOrFile);
    void showInFileManager (const std::string& path);
}
