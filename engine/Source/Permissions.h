#pragma once
#include <functional>

//==============================================================================
// macOS counts reading the virtual device as "microphone". Opening it before the
// user has answered blocks the calling thread until they do, so ask first.
//==============================================================================
namespace permissions
{
    enum class State { undecided, denied, granted };
    State microphone();
    void requestMicrophone (std::function<void()> answered);   // called on the main thread
}
