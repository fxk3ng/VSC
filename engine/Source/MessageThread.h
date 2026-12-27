#pragma once

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <memory>
#include <mutex>
#include <juce_events/juce_events.h>

//==============================================================================
// Runs a device-reconfiguration on the message thread (JUCE requires that) and
// waits for it. While the control server is being stopped, the message thread is
// itself waiting for the HTTP threads, so a plain wait would deadlock: in that
// case the call is abandoned instead. Returns false if it was abandoned.
//==============================================================================
namespace messagethread
{
    inline std::atomic<int>& closing() { static std::atomic<int> n { 0 }; return n; }

    // Held by the message thread while it joins the HTTP threads.
    struct ScopedClosing
    {
        ScopedClosing()  { ++closing(); }
        ~ScopedClosing() { --closing(); }
    };

    template <typename Fn>
    bool call (Fn&& fn)
    {
        auto* mm = juce::MessageManager::getInstanceWithoutCreating();
        if (mm == nullptr || mm->isThisTheMessageThread()) { fn(); return true; }

        struct State { std::mutex m; std::condition_variable cv; enum { waiting, running, done, dropped } s = waiting; };
        auto st = std::make_shared<State>();
        auto* f = &fn;                       // only used while we are still waiting below
        juce::MessageManager::callAsync ([st, f]
        {
            { std::lock_guard<std::mutex> lk (st->m); if (st->s != State::waiting) return; st->s = State::running; }
            (*f)();
            { std::lock_guard<std::mutex> lk (st->m); st->s = State::done; }
            st->cv.notify_all();
        });

        std::unique_lock<std::mutex> lk (st->m);
        while (st->s != State::done)
        {
            st->cv.wait_for (lk, std::chrono::milliseconds (50));
            if (st->s == State::waiting && closing().load() > 0) { st->s = State::dropped; return false; }
        }
        return true;
    }
}
