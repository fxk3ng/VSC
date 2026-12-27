#pragma once

#include <atomic>

//==============================================================================
// TripleBuffer — hands a plain-data value from one writer to one reader without
// locks. The writer always owns a slot the reader cannot see, so (unlike a
// two-bank flip) two quick updates can never overwrite what the reader is using.
// Several writer threads must share a mutex around write(). The reader side is
// wait-free and safe on the audio thread. T must be trivially copyable in spirit:
// no heap allocation on assignment.
//==============================================================================
template <typename T>
class TripleBuffer
{
public:
    // --- writer ---
    void write (const T& value)
    {
        slots[back] = value;
        back = middle.exchange (back | kFresh, std::memory_order_acq_rel) & kIndex;
    }

    // --- reader ---
    // Take the newest value, if there is one. Returns true when it changed.
    bool pull() noexcept
    {
        if ((middle.load (std::memory_order_relaxed) & kFresh) == 0) return false;
        front = middle.exchange (front, std::memory_order_acq_rel) & kIndex;
        return true;
    }
    const T& get() const noexcept { return slots[front]; }

private:
    static constexpr int kFresh = 4, kIndex = 3;
    T slots[3] {};
    std::atomic<int> middle { 1 };
    int front = 0;   // reader only
    int back  = 2;   // writer only
};
