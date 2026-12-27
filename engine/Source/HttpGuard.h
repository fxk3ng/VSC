#pragma once

#include <algorithm>
#include <string>

//==============================================================================
// HttpGuard — the rules that decide whether a request may reach the control API.
// Pure functions on strings, so they are unit-tested without a server.
//
// Threat model: every website the user visits can make their browser send requests
// to 127.0.0.1, and DNS rebinding can make a website LOOK like this server. So:
//   1. A local client must address us by a loopback name (defeats rebinding).
//   2. If the browser sends an Origin, it must be this very server (defeats CSRF).
//   3. A POST must be application/json, which a web page cannot send across
//      origins without a preflight that we never grant. The same holds for the
//      application/octet-stream in which measurements are uploaded.
//   4. Anyone who is not on this Mac needs the pairing token.
//   5. After a refusal the connection ends: the body was not read, and what is in
//      it must not be taken for the next request (GuardedServer in ControlServer.cpp).
// The browser extension uses one route of its own; see ControlServer.
//==============================================================================
namespace httpguard
{
    inline std::string lower (std::string s)
    {
        for (auto& c : s) if (c >= 'A' && c <= 'Z') c = (char) (c + 32);
        return s;
    }

    inline bool isLoopbackAddress (const std::string& ip)
    {
        return ip.rfind ("127.", 0) == 0 || ip == "::1" || ip.rfind ("::ffff:127.", 0) == 0;
    }

    // "localhost:8777" -> "localhost", "[::1]:8777" -> "[::1]"
    inline std::string hostName (const std::string& hostHeader)
    {
        const auto h = lower (hostHeader);
        if (! h.empty() && h[0] == '[') { const auto e = h.find (']'); return e == std::string::npos ? std::string() : h.substr (0, e + 1); }
        return h.substr (0, h.find (':'));
    }

    inline bool isLoopbackHost (const std::string& hostHeader)
    {
        const auto h = hostName (hostHeader);
        return h == "localhost" || h == "127.0.0.1" || h == "[::1]";
    }

    // No Origin at all is fine: that is a same-origin GET or a non-browser client.
    inline bool isSameOrigin (const std::string& origin, const std::string& hostHeader)
    {
        return origin.empty() || lower (origin) == "http://" + lower (hostHeader);
    }

    inline bool isExtensionOrigin (const std::string& origin)
    {
        return origin.rfind ("moz-extension://", 0) == 0 || origin.rfind ("chrome-extension://", 0) == 0;
    }

    inline bool isType (const std::string& contentType, const char* wanted)
    {
        const auto t = lower (contentType.substr (0, contentType.find (';')));
        const auto e = t.find_last_not_of (" \t");
        return e != std::string::npos && t.substr (0, e + 1) == wanted;
    }

    // The JSON parser is recursive, so deeply nested input overflows its stack.
    inline bool jsonDepthOk (const std::string& body, int maxDepth = 32)
    {
        int depth = 0; bool inString = false, escaped = false;
        for (char c : body)
        {
            if (inString)
            {
                if (escaped) escaped = false;
                else if (c == '\\') escaped = true;
                else if (c == '"') inString = false;
            }
            else if (c == '"') inString = true;
            else if (c == '[' || c == '{') { if (++depth > maxDepth) return false; }
            else if (c == ']' || c == '}') --depth;
        }
        return true;
    }

    // Value of one cookie, or empty.
    inline std::string cookie (const std::string& header, const std::string& name)
    {
        size_t i = 0;
        while (i < header.size())
        {
            while (i < header.size() && (header[i] == ' ' || header[i] == ';')) ++i;
            const auto end = std::min (header.find (';', i), header.size());
            const auto eq = header.find ('=', i);
            if (eq != std::string::npos && eq < end && header.compare (i, eq - i, name) == 0 && eq - i == name.size())
                return header.substr (eq + 1, end - eq - 1);
            i = end;
        }
        return {};
    }

    // Constant time for equal lengths; an empty token never matches.
    inline bool tokenMatches (const std::string& given, const std::string& expected)
    {
        if (expected.empty() || given.size() != expected.size()) return false;
        unsigned diff = 0;
        for (size_t i = 0; i < given.size(); ++i) diff |= (unsigned) (unsigned char) (given[i] ^ expected[i]);
        return diff == 0;
    }

    struct Request
    {
        std::string method, path, remoteAddress, host, origin, contentType, token;
        bool taggedExtension = false;    // carries X-VSC-Extension
        unsigned long long length = 0;   // of the body
    };

    constexpr unsigned long long maxJson = 16 * 1024 * 1024;      // tab lists carry inlined icons
    constexpr unsigned long long maxUpload = 96 * 1024 * 1024;    // a measurement at 25 positions

    // Returns 0 when the request may proceed, otherwise the HTTP status to answer.
    inline int check (const Request& r, const std::string& expectedToken)
    {
        const bool local = isLoopbackAddress (r.remoteAddress);
        if (local)
        {
            if (! isLoopbackHost (r.host)) return 403;
        }
        else if (! tokenMatches (r.token, expectedToken))
            return 401;

        if (r.path == "/api/browser/sync")
        {
            // Local browsers only. A page cannot forge either sign without a
            // preflight; Firefox does not reliably send an Origin here.
            if (! local || ! (isExtensionOrigin (r.origin) || r.taggedExtension)) return 403;
            if (r.method == "OPTIONS") return 0;
        }
        else if (! isSameOrigin (r.origin, r.host))
            return 403;

        const bool upload = r.path == "/api/measurements/file";
        if (r.method != "GET" && r.method != "HEAD" && ! isType (r.contentType, upload ? "application/octet-stream" : "application/json")) return 415;
        if (r.length > (upload ? maxUpload : maxJson)) return 413;
        return 0;
    }
}
