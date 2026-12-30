#include "../MenuBar.h"
#include <algorithm>
#include <cmath>
#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#import <os/log.h>

static const CGFloat kWidth = 380, kGap = 5, kEdge = 8;
static NSString* juceStringToNS (const juce::String& s) { return (__bridge_transfer NSString*) s.toCFString(); }
static NSColor* background() { return [NSColor colorWithSRGBRed: 0x17 / 255.0 green: 0x18 / 255.0 blue: 0x1a / 255.0 alpha: 1]; }

// Takes the keyboard without making VSC the active app, so the one you work with stays in front.
@interface VSCMenuPanel : NSPanel
@end
@implementation VSCMenuPanel
- (BOOL) canBecomeKeyWindow { return YES; }
@end

@interface VSCMenuBar : NSObject <NSWindowDelegate, WKNavigationDelegate>
- (instancetype) initWithURL: (NSURL*) pageURL;
- (void) openWithMore: (bool) more;
- (void) close;
- (void) setHeight: (CGFloat) points more: (bool) withMore;
- (void) setMuted: (BOOL) muted;
- (void) remove;
@property (nonatomic) std::function<bool()> canLoad;
@property (nonatomic) std::function<void()> openWindow;
@end

@implementation VSCMenuBar
{
    NSURL* url;
    NSStatusItem* item;
    VSCMenuPanel* panel;
    WKWebView* page;
    id clicks;                            // elsewhere, while the panel is open
    bool more, tall;                      // opened with the Option key held, and what the page has now
    CGFloat heights[2];                   // of the page without and with more
    NSTimeInterval closedAt;
}

- (instancetype) initWithURL: (NSURL*) pageURL
{
    if ((self = [super init]) == nil) return nil;
    url = pageURL;
    heights[0] = heights[1] = 300;
    item = [NSStatusBar.systemStatusBar statusItemWithLength: NSVariableStatusItemLength];
    item.autosaveName = @"VSC";
    item.button.target = self;
    item.button.action = @selector (clicked);
    [item.button sendActionOn: NSEventMaskLeftMouseDown | NSEventMaskRightMouseDown];
    [self setMuted: NO];
    return self;
}

// The curve of the app icon. macOS gives it the colour that fits the menu bar.
- (void) setMuted: (BOOL) muted
{
    NSImage* image = [NSImage imageWithSize: NSMakeSize (21, 15) flipped: YES drawingHandler: ^BOOL (NSRect)
    {
        NSAffineTransform* scale = [NSAffineTransform transform];
        [scale scaleBy: 21.0 / 24.0];
        [scale concat];
        NSBezierPath* curve = [NSBezierPath bezierPath];
        [curve moveToPoint: NSMakePoint (1.2, 14.5)];
        [curve curveToPoint: NSMakePoint (12, 3.6) controlPoint1: NSMakePoint (6.6, 14.5) controlPoint2: NSMakePoint (7.2, 3.6)];
        [curve curveToPoint: NSMakePoint (22.8, 14.5) controlPoint1: NSMakePoint (16.8, 3.6) controlPoint2: NSMakePoint (17.4, 14.5)];
        curve.lineWidth = 2;
        curve.lineCapStyle = NSLineCapStyleRound;
        [curve stroke];
        NSBezierPath* dot = [NSBezierPath bezierPathWithOvalInRect: NSMakeRect (9.5, 1.1, 5, 5)];
        dot.lineWidth = 2;
        NSGraphicsContext* const context = NSGraphicsContext.currentContext;
        context.compositingOperation = NSCompositingOperationClear;
        [dot fill];
        context.compositingOperation = NSCompositingOperationSourceOver;
        [dot stroke];
        if (muted)
        {
            NSBezierPath* cross = [NSBezierPath bezierPath];              // under the curve
            for (int down = 0; down < 2; ++down)
            {
                [cross moveToPoint: NSMakePoint (9.4, down ? 10.4 : 15.6)];
                [cross lineToPoint: NSMakePoint (14.6, down ? 15.6 : 10.4)];
            }
            cross.lineCapStyle = NSLineCapStyleRound;
            cross.lineWidth = 2;
            [cross stroke];
        }
        return YES;
    }];
    [image setTemplate: YES];
    image.accessibilityDescription = muted ? @"VSC, muted" : @"VSC";
    item.button.image = image;
    item.button.toolTip = [image.accessibilityDescription stringByAppendingString: @"\nOption-click for more"];
}

- (void) clicked
{
    // The icon belongs to another process. Since macOS 27 the current event need not be the click any
    // more (Apple TN3212), and then it knows of no keys. So the keyboard is asked, too.
    const NSEventModifierFlags event = NSApp.currentEvent.modifierFlags, now = NSEvent.modifierFlags;
    const auto session = CGEventSourceFlagsState (kCGEventSourceStateCombinedSessionState);
    const bool option = ((event | now) & NSEventModifierFlagOption) != 0 || (session & kCGEventFlagMaskAlternate) != 0;
    os_log (OS_LOG_DEFAULT, "VSC icon clicked: event type %ld, Option in the event %d, held now %d, in the session %d", (long) NSApp.currentEvent.type,
            (event & NSEventModifierFlagOption) != 0, (now & NSEventModifierFlagOption) != 0, (session & kCGEventFlagMaskAlternate) != 0);
    // The click that closes the panel, because that lost the keyboard to it, must not open it again.
    if (panel.visible) [self close];
    else if (NSProcessInfo.processInfo.systemUptime - closedAt > 0.3) [self openWithMore: option];
}

- (void) sayMore { [page evaluateJavaScript: more ? @"location.hash = 'more'" : @"location.hash = ''" completionHandler: nil]; }

- (void) openWithMore: (bool) withMore
{
    if (panel.visible) return;
    more = tall = withMore;
    if (! self.canLoad()) { self.openWindow(); return; }
    if (panel == nil)
    {
        panel = [[VSCMenuPanel alloc] initWithContentRect: NSMakeRect (0, 0, kWidth, heights[more]) styleMask: NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel
                                                  backing: NSBackingStoreBuffered defer: YES];
        panel.title = @"VSC";
        panel.delegate = self;
        panel.releasedWhenClosed = NO;
        panel.hidesOnDeactivate = NO;
        panel.level = NSStatusWindowLevel;
        panel.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary | NSWindowCollectionBehaviorTransient | NSWindowCollectionBehaviorIgnoresCycle;
        panel.opaque = NO;
        panel.backgroundColor = NSColor.clearColor;
        panel.hasShadow = YES;
        panel.appearance = [NSAppearance appearanceNamed: NSAppearanceNameDarkAqua];
        NSView* frame = panel.contentView;
        frame.wantsLayer = YES;
        frame.layer.cornerRadius = 12;
        frame.layer.masksToBounds = YES;
        frame.layer.borderWidth = 1;
        frame.layer.borderColor = [NSColor colorWithWhite: 1 alpha: 0.16].CGColor;
        frame.layer.backgroundColor = background().CGColor;
    }
    if (page == nil)
    {
        page = [[WKWebView alloc] initWithFrame: panel.contentView.bounds configuration: [WKWebViewConfiguration new]];
        page.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        page.navigationDelegate = self;
        page.underPageBackgroundColor = background();
        page.hidden = YES;                // until it is drawn, so that nothing white flashes up
        [panel.contentView addSubview: page];
        [page loadRequest: [NSURLRequest requestWithURL: url]];
    }
    else [self sayMore];
    [self place];
    [panel makeKeyAndOrderFront: nil];
    [panel makeFirstResponder: page];
    [item.button highlight: YES];
    dispatch_async (dispatch_get_main_queue(), ^{ if (self->panel.visible) [self->item.button highlight: YES]; });        // the end of the click takes it away

    __weak VSCMenuBar* weak = self;
    clicks = [NSEvent addGlobalMonitorForEventsMatchingMask: NSEventMaskLeftMouseDown | NSEventMaskRightMouseDown handler: ^(NSEvent*) { [weak close]; }];
}

// Under the icon, and within the screen. Its upper edge stays where it is when the height changes.
- (void) place
{
    NSWindow* bar = item.button.window;
    NSScreen* screen = bar.screen != nil ? bar.screen : NSScreen.mainScreen;
    const NSRect icon = [bar convertRectToScreen: [item.button convertRect: item.button.bounds toView: nil]], room = screen.visibleFrame;
    const bool shown = bar.screen != nil && NSIntersectsRect (icon, screen.frame);
    const CGFloat top = (shown ? std::min (NSMinY (icon), NSMaxY (room)) : NSMaxY (room)) - kGap, h = std::min (heights[tall], top - NSMinY (room) - kEdge);
    const CGFloat x = std::max (NSMinX (room) + kEdge, std::min ((shown ? NSMidX (icon) : NSMaxX (room)) - kWidth / 2, NSMaxX (room) - kWidth - kEdge));
    [panel setFrame: NSMakeRect (std::round (x), std::round (top - h), kWidth, h) display: YES];
    [panel invalidateShadow];
}

- (void) setHeight: (CGFloat) points more: (bool) withMore
{
    tall = withMore;
    heights[tall] = std::clamp (points, (CGFloat) 80, (CGFloat) 4000);
    if (panel.visible) [self place];
}

- (void) close
{
    if (clicks != nil) { [NSEvent removeMonitor: clicks]; clicks = nil; }
    if (! panel.visible) return;
    closedAt = NSProcessInfo.processInfo.systemUptime;
    [panel orderOut: nil];
    [item.button highlight: NO];
}

- (void) remove
{
    [self close];
    page.navigationDelegate = nil;
    panel.delegate = nil;
    [NSStatusBar.systemStatusBar removeStatusItem: item];
}

- (void) windowDidResignKey: (NSNotification*) n { [self close]; }

- (void) webView: (WKWebView*) view decidePolicyForNavigationAction: (WKNavigationAction*) action decisionHandler: (void (^) (WKNavigationActionPolicy)) decide
{
    decide ([action.request.URL.host isEqual: url.host] && [action.request.URL.port isEqual: url.port] ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}
- (void) webView: (WKWebView*) view didFinishNavigation: (WKNavigation*) n { [self sayMore]; page.hidden = NO; [panel makeFirstResponder: page]; }
- (void) webView: (WKWebView*) view didFailProvisionalNavigation: (WKNavigation*) n withError: (NSError*) e
{
    [page removeFromSuperview];
    page = nil;                           // the next click tries again
    if (panel.visible) { [self close]; self.openWindow(); }
}
- (void) webViewWebContentProcessDidTerminate: (WKWebView*) view { [page reload]; }
@end

// "The app was opened again": a click in the Dock, the Finder, Spotlight.
@interface VSCReopen : NSObject
@property (nonatomic) std::function<void()> asked;
@end
@implementation VSCReopen
- (void) reopen: (NSAppleEventDescriptor*) event reply: (NSAppleEventDescriptor*) reply { if (self.asked) self.asked(); }
@end

//==============================================================================
struct MenuBar::Pimpl
{
    VSCMenuBar* bar = nil;
    id keys = nil;
    bool muted = false;
};

MenuBar::MenuBar (juce::String url, std::function<bool()> canLoad, std::function<void()> openWindow) : pimpl (std::make_unique<Pimpl>())
{
    auto* bar = [[VSCMenuBar alloc] initWithURL: [NSURL URLWithString: juceStringToNS (url)]];
    bar.canLoad = std::move (canLoad);
    bar.openWindow = std::move (openWindow);
    pimpl->bar = bar;

    // Cmd-W closes the window in front, as everywhere on a Mac.
    pimpl->keys = [NSEvent addLocalMonitorForEventsMatchingMask: NSEventMaskKeyDown handler: ^NSEvent* (NSEvent* e)
    {
        const auto held = e.modifierFlags & (NSEventModifierFlagCommand | NSEventModifierFlagShift | NSEventModifierFlagOption | NSEventModifierFlagControl);
        NSString* const typed = e.charactersIgnoringModifiers;
        if (held != NSEventModifierFlagCommand || typed == nil || [typed caseInsensitiveCompare: @"w"] != NSOrderedSame) return e;
        if ([e.window isKindOfClass: VSCMenuPanel.class]) [bar close];
        else if ((e.window.styleMask & NSWindowStyleMaskClosable) != 0) [e.window performClose: nil];
        else return e;
        return nil;
    }];
}

MenuBar::~MenuBar()
{
    [NSEvent removeMonitor: pimpl->keys];
    [pimpl->bar remove];
}

bool MenuBar::isThere() const          { return true; }
void MenuBar::open (bool more)         { [pimpl->bar openWithMore: more]; }
void MenuBar::close()                  { [pimpl->bar close]; }
void MenuBar::setHeight (int h, bool more) { [pimpl->bar setHeight: h more: more]; }
void MenuBar::setMuted (bool m)        { if (m != pimpl->muted) { pimpl->muted = m; [pimpl->bar setMuted: m]; } }

void MenuBar::setInDock (bool there)
{
    const auto to = there ? NSApplicationActivationPolicyRegular : NSApplicationActivationPolicyAccessory;
    if (NSApp.activationPolicy != to) [NSApp setActivationPolicy: to];
}

void MenuBar::leaveFullScreen (void* nativeWindow, std::function<void()> then)
{
    NSWindow* const window = ((__bridge NSView*) nativeWindow).window;
    if ((window.styleMask & NSWindowStyleMaskFullScreen) == 0) return then();
    __block id left = nil;
    left = [NSNotificationCenter.defaultCenter addObserverForName: NSWindowDidExitFullScreenNotification object: window queue: nil usingBlock: ^(NSNotification*)
    {
        [NSNotificationCenter.defaultCenter removeObserver: left];
        left = nil;
        dispatch_async (dispatch_get_main_queue(), ^{ then(); });
    }];
    [window toggleFullScreen: nil];
}

void MenuBar::onReopen (std::function<void()> f)
{
    static VSCReopen* handler = [VSCReopen new];
    handler.asked = std::move (f);
    [NSAppleEventManager.sharedAppleEventManager setEventHandler: handler andSelector: @selector (reopen:reply:) forEventClass: kCoreEventClass andEventID: kAEReopenApplication];
}
