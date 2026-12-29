#include "BrowserSetup.h"
#import <AppKit/AppKit.h>

namespace browsersetup
{
    const std::vector<Browser>& known()
    {
        static const std::vector<Browser> list {
            { "chrome",   "Google Chrome",  "com.google.Chrome", "com.google.Chrome" },
            { "brave",    "Brave",          "com.brave.Browser", "com.brave.Browser" },
            { "edge",     "Microsoft Edge", "com.microsoft.edgemac", "com.microsoft.edgemac" },
            { "vivaldi",  "Vivaldi",        "com.vivaldi.Vivaldi", "com.vivaldi.Vivaldi" },
            { "opera",    "Opera",          "com.operasoftware.Opera", "com.operasoftware.Opera" },
            { "chromium", "Chromium",       "org.chromium.Chromium", "org.chromium.Chromium" },
            { "firefox",  "Firefox",        "org.mozilla.firefox", "org.mozilla." },           // the Developer Edition and Nightly differ
        };
        return list;
    }

    static NSString* text (const std::string& s)
    {
        NSString* t = [NSString stringWithUTF8String:s.c_str()];
        return t != nil ? t : @"";
    }

    static NSURL* appUrl (const std::string& bundleId)
    {
        return [[NSWorkspace sharedWorkspace] URLForApplicationWithBundleIdentifier:text (bundleId)];
    }

    bool isInstalled (const std::string& bundleId) { return appUrl (bundleId) != nil; }

    void openIn (const std::string& bundleId, const std::string& urlOrFile)
    {
        NSURL* target = urlOrFile.rfind ("/", 0) == 0 ? [NSURL fileURLWithPath:text (urlOrFile)] : [NSURL URLWithString:text (urlOrFile)];
        NSURL* app = appUrl (bundleId);
        if (target == nil || app == nil) return;
        [[NSWorkspace sharedWorkspace] openURLs:@[ target ] withApplicationAtURL:app
                                  configuration:[NSWorkspaceOpenConfiguration configuration]
                              completionHandler:^(NSRunningApplication*, NSError* e)
                                                 { if (e != nil) NSLog (@"VSC: could not open the browser: %@", e.localizedDescription); }];
    }

    void showInFileManager (const std::string& path)
    {
        [[NSWorkspace sharedWorkspace] activateFileViewerSelectingURLs:@[ [NSURL fileURLWithPath:text (path)] ]];
    }
}
