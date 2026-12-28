#pragma once

#include <algorithm>
#include <array>
#include <atomic>
#include <memory>
#include <vector>

//==============================================================================
// SharedList - objects that the audio thread visits without ever waiting, while
// other threads add and remove some. Every change is a new copy of the list. The
// writer never touches the copy in use or the one being read, so three are enough,
// however often it changes. A copy keeps its objects alive, and only the writer lets
// go of them: nothing is ever freed on the audio thread.
//
// One reader, and one writer at a time.
//==============================================================================
template <typename T, size_t kMax = 64>
class SharedList
{
public:
    void publish (const std::vector<std::shared_ptr<T>>& list)
    {
        const int live = current.load(), read = reading.load();
        int k = 0;
        while (k == live || k == read) ++k;
        auto& c = copies[(size_t) k];
        c.keep = list;
        c.n = std::min (list.size(), kMax);
        for (size_t i = 0; i < c.n; ++i) c.ptr[i] = list[i].get();
        current.store (k);
        // Let go of what is out. A reader that is about to take an old copy looks again and finds the new one.
        for (int j = 0; j < (int) copies.size(); ++j)
            if (j != k && j != reading.load()) copies[(size_t) j].keep.clear();
    }

    template <typename Visit>
    void forEach (Visit&& visit) noexcept
    {
        // Say which one is read, then look again: it counts only if it is still the current one.
        int k = current.load();
        for (;;)
        {
            reading.store (k);
            const int now = current.load();
            if (now == k) break;
            k = now;
        }
        const auto& c = copies[(size_t) k];
        for (size_t i = 0; i < c.n; ++i) visit (*c.ptr[i]);
        reading.store (-1);
    }

private:
    struct Copy
    {
        std::vector<std::shared_ptr<T>> keep;
        std::array<T*, kMax> ptr {};
        size_t n = 0;
    };
    std::array<Copy, 3> copies;
    std::atomic<int> current { 0 }, reading { -1 };          // sequentially consistent on purpose
};
