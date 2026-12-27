// Tests for the request rules in HttpGuard.h. No server, no network.
#include "../Source/PeakMeter.h"
#include "../Source/TabLevels.h"
#include "../Source/HttpGuard.h"
#include <cstdio>

using namespace httpguard;
static int failures = 0;
static void check (bool ok, const char* what) { std::printf ("%s  %s\n", ok ? "ok  " : "FAIL", what); if (! ok) ++failures; }

static void testMeters()
{
    PeakMeter m;
    m.push (0.5f, 10.0);
    check (std::fabs (m.read (10.0) - 0.5f) < 1e-6f, "a meter shows the peak at once");
    check (std::fabs (20 * std::log10 (m.read (11.0) / 0.5f) + 57.9f) < 0.1f, "and falls by 58 dB in a second");
    for (int i = 1; i <= 1000; ++i) m.push (0.0f, 10.0 + i * 0.001);
    check (std::fabs (20 * std::log10 (m.read (11.0) / 0.5f) + 57.9f) < 0.1f, "at any buffer size");
    check (m.read (20.0) == 0.0f, "down to nothing, not to a tiny rest");

    using namespace tablevels;
    auto near = [] (float a, float b) { return std::fabs (a - b) < 1e-4f; };
    const Tab silent, plays { true }, half { true, true, 0.4f, 0.03f };
    const Browser b { true, 0.5f, 0.04f, 1.0f };
    auto v = of (b, { silent, plays });
    check (v[0] == 0 && v[1] == 0.5f, "the only tab that plays has the level of its browser");
    v = of (b, { { true, true, 0.3f, 0.01f }, silent });
    check (v[0] == 0.5f, "also if the page was measured");
    v = of (b, { half, plays });
    check (near (v[0], 0.4f) && near (v[1], 0.25f), "of two tabs, the other one gets the rest of the energy");
    v = of ({ true, 0.25f, 0.01f, 0.5f }, { half, plays });
    check (near (v[0], 0.2f) && near (v[1], 0.125f), "after the volume of the app");
    v = of (b, { { true, true, 0.5f, 0.05f }, plays });
    check (v[1] == unknown, "if there is enough left to tell");
    v = of (b, { half, plays, plays });
    check (near (v[0], 0.4f) && v[1] == unknown && v[2] == unknown, "two tabs that cannot be measured are not guessed");
    v = of ({}, { half, plays });
    check (near (v[0], 0.4f) && v[1] == unknown, "nor is one, if the browser is not measured");
}

int main()
{
    const std::string tok (32, 'a');
    Request ui; ui.method = "POST"; ui.path = "/api/eq"; ui.remoteAddress = "127.0.0.1"; ui.host = "127.0.0.1:8777";
    ui.origin = "http://127.0.0.1:8777"; ui.contentType = "application/json; charset=utf-8";
    auto with = [&] (auto change) { Request r = ui; change (r); return check (r, tok); };
    using R = Request&;

    check (with ([] (R) {}) == 0, "own UI may POST");
    check (with ([] (R r) { r.host = "localhost:8777"; r.origin = "http://localhost:8777"; }) == 0, "own UI via localhost");
    check (with ([] (R r) { r.host = "localhost:5173"; r.origin = "http://localhost:5173"; }) == 0, "Vite dev proxy");
    check (with ([] (R r) { r.origin = ""; }) == 0, "curl without Origin");
    check (with ([] (R r) { r.origin = "https://evil.example"; }) == 403, "foreign website refused");
    check (with ([] (R r) { r.origin = "http://localhost:3000"; }) == 403, "other local web server refused");
    check (with ([] (R r) { r.origin = "null"; }) == 403, "sandboxed page refused");
    check (with ([] (R r) { r.origin = "chrome-extension://abc"; }) == 403, "extension refused outside its route");
    check (with ([] (R r) { r.host = "evil.example:8777"; r.origin = "http://evil.example:8777"; }) == 403, "DNS rebinding refused");
    check (with ([] (R r) { r.host = "localhost.evil.example"; r.origin = ""; }) == 403, "look-alike host refused");
    check (with ([] (R r) { r.host = ""; }) == 403, "missing Host refused");
    check (with ([] (R r) { r.contentType = "text/plain"; }) == 415, "text/plain POST refused");
    check (with ([] (R r) { r.contentType = ""; }) == 415, "POST without type refused");
    check (with ([] (R r) { r.contentType = "application/octet-stream"; }) == 415, "binary data refused");
    check (with ([] (R r) { r.contentType = "application/octet-stream"; r.path = "/api/measurements/file"; }) == 0, "except for a measurement");
    check (with ([] (R r) { r.contentType = "text/plain"; r.path = "/api/measurements/file"; }) == 415, "which a website cannot send");
    check (with ([] (R r) { r.contentType = "text/plain; application/json"; }) == 415, "type smuggling refused");
    check (with ([] (R r) { r.length = 17u << 20; }) == 413, "oversized JSON refused");
    check (with ([] (R r) { r.length = 24u << 20; r.contentType = "application/octet-stream"; r.path = "/api/measurements/file"; }) == 0, "a measurement may be larger");
    check (with ([] (R r) { r.length = 97u << 20; r.contentType = "application/octet-stream"; r.path = "/api/measurements/file"; }) == 413, "but not endless");

    auto lan = [&] (std::string t) { return with ([&] (R r) { r.remoteAddress = "192.0.2.7"; r.host = "mac.local:8777"; r.origin = "http://mac.local:8777"; r.token = t; }); };
    check (lan ("") == 401, "LAN client without token refused");
    check (lan (std::string (32, 'b')) == 401, "LAN client with wrong token refused");
    check (lan (tok) == 0, "paired LAN client accepted");
    { Request r = ui; r.remoteAddress = "192.0.2.7"; r.token = ""; check (check (r, "") == 401, "empty token never matches"); }

    auto ext = [&] (auto change) { return with ([&] (R r) { r.path = "/api/browser/sync"; r.origin = "chrome-extension://abc"; change (r); }); };
    check (ext ([] (R) {}) == 0, "extension may sync");
    check (ext ([] (R r) { r.origin = ""; r.taggedExtension = true; }) == 0, "Firefox add-on without Origin may sync");
    check (ext ([] (R r) { r.origin = "https://evil.example"; }) == 403, "website may not sync");
    check (ext ([] (R r) { r.remoteAddress = "192.0.2.7"; r.token = std::string (32, 'a'); }) == 403, "no sync from the LAN");

    check (jsonDepthOk (std::string (32, '[')) && ! jsonDepthOk (std::string (33, '[')), "nesting limit");
    check (jsonDepthOk ("{\"a\":\"" + std::string (5000, '[') + "\"}"), "brackets in strings do not count");
    check (jsonDepthOk ("{\"a\":\"\\\"" + std::string (99, '{') + "\"}"), "escaped quotes handled");
    check (cookie ("x=1; vsc_pair=abc; y=2", "vsc_pair") == "abc" && cookie ("xvsc_pair=abc", "vsc_pair").empty()
           && cookie ("vsc_pair", "vsc_pair").empty(), "cookie parsing");

    testMeters();

    std::printf ("\n%s (%d failed)\n", failures == 0 ? "PASS" : "FAIL", failures);
    return failures == 0 ? 0 : 1;
}
