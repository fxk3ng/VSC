// Test helper: ask a running app to quit, the way Cmd-Q does. Usage: quit_app <pid>
#import <AppKit/AppKit.h>
int main (int argc, char** argv)
{
    @autoreleasepool
    {
        NSRunningApplication* app = argc > 1 ? [NSRunningApplication runningApplicationWithProcessIdentifier:atoi (argv[1])] : nil;
        return app != nil && [app terminate] ? 0 : 1;
    }
}
