#pragma once

#include <string>
#include <sys/types.h>

//==============================================================================
// OutputGuard — the Mac must not stay silent when VSC is gone.
//
// While the engine runs, the Mac plays into the virtual device. If the engine
// ends for any reason, nobody passes that sound on. A tiny helper process
// (OutputGuardMain.cpp) waits at the other end of a pipe. When the pipe closes,
// whether by quitting, a crash or kill -9, it switches the Mac to the output the
// engine was using. It also notes what it changed, so that the next start of the
// engine can put the Mac back on the virtual device.
//
// Nothing is touched if the Mac was not playing into the virtual device.
//
// On Linux the virtual device belongs to the engine. When that ends, it is gone, and the
// session manager moves the apps to the output that was there before, or back when it
// returns. What stays are the volumes that the app mixer gave to the streams of the apps:
// there the helper (linux/OutputGuardMain.cpp) takes those back.
//==============================================================================
class OutputGuard
{
public:
    ~OutputGuard() { release(); }

    // Undo what the helper did when the engine last ended, unless the user has
    // chosen another output since.
    static void restoreVirtualOutput (const std::string& noteFile);

    void start (const std::string& helper, const std::string& loopbackUid, const std::string& noteFile);
    void setOutput (const std::string& uid);   // the engine now plays through this device
    void release();                            // let the helper do its work now, and wait for it

private:
    int pipeFd = -1;
    pid_t pid = 0;
    std::string lastUid;
};
