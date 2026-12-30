// Test helper: what a running app shows. Usage: windows <pid>
// "dock" or "background", then each window on the screen as <level> <width>x<height>+<x>+<y>. The icon in the menu bar is not among them.
#import <AppKit/AppKit.h>
int main (int argc, char** argv)
{
    @autoreleasepool
    {
        const int pid = argc > 1 ? atoi (argv[1]) : 0;
        NSRunningApplication* app = [NSRunningApplication runningApplicationWithProcessIdentifier: pid];
        if (app == nil) return 1;
        printf ("%s%s\n", app.activationPolicy == NSApplicationActivationPolicyRegular ? "dock" : "background", app.active ? " active" : "");
        NSArray* all = CFBridgingRelease (CGWindowListCopyWindowInfo (kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
        for (NSDictionary* w in all)
        {
            CGRect r = CGRectZero;
            CGRectMakeWithDictionaryRepresentation ((__bridge CFDictionaryRef) w[(id) kCGWindowBounds], &r);
            if ([w[(id) kCGWindowOwnerPID] intValue] == pid && r.size.height > 40) printf ("%d %.0fx%.0f+%.0f+%.0f\n", [w[(id) kCGWindowLayer] intValue], r.size.width, r.size.height, r.origin.x, r.origin.y);
        }
        return 0;
    }
}
