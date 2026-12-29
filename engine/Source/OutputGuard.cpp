#include "OutputGuard.h"
#include "SystemAudio.h"

#include <cerrno>
#include <csignal>
#include <fcntl.h>
#include <fstream>
#include <spawn.h>
#include <sys/wait.h>
#include <unistd.h>

extern char** environ;

void OutputGuard::restoreVirtualOutput (const std::string& noteFile)
{
    std::ifstream f (noteFile);
    std::string what, uid;
    const auto loopback = systemaudio::loopbackDevice();
    while (loopback != 0 && std::getline (f, what, ' ') && std::getline (f, uid))
    {
        const bool alerts = what == "alerts";
        if (systemaudio::uid (systemaudio::defaultOutput (alerts)) == uid)
            systemaudio::setDefaultOutput (loopback, alerts);
    }
    ::unlink (noteFile.c_str());
}

void OutputGuard::start (const std::string& helper, const std::string& loopbackUid, const std::string& noteFile)
{
    if (pid != 0 || loopbackUid.empty() || ::access (helper.c_str(), X_OK) != 0) return;

    int fds[2];
    if (::pipe (fds) != 0) return;
    ::fcntl (fds[0], F_SETFD, FD_CLOEXEC);      // no other child may keep the pipe open
    ::fcntl (fds[1], F_SETFD, FD_CLOEXEC);
   #if __APPLE__
    ::fcntl (fds[1], F_SETNOSIGPIPE, 1);
   #else
    std::signal (SIGPIPE, SIG_IGN);             // a write to a helper that is gone just fails
   #endif

    posix_spawn_file_actions_t actions;
    posix_spawn_file_actions_init (&actions);
    posix_spawn_file_actions_adddup2 (&actions, fds[0], STDIN_FILENO);
    posix_spawnattr_t attr;
    posix_spawnattr_init (&attr);
    posix_spawnattr_setflags (&attr, POSIX_SPAWN_SETSID);       // survives what ends the engine
    char* argv[] = { const_cast<char*> (helper.c_str()), const_cast<char*> (loopbackUid.c_str()),
                     const_cast<char*> (noteFile.c_str()), nullptr };
    if (::posix_spawn (&pid, helper.c_str(), &actions, &attr, argv, environ) != 0) pid = 0;
    posix_spawnattr_destroy (&attr);
    posix_spawn_file_actions_destroy (&actions);
    ::close (fds[0]);
    if (pid == 0) { ::close (fds[1]); return; }
    pipeFd = fds[1];
}

void OutputGuard::setOutput (const std::string& uid)
{
    if (pipeFd < 0 || uid.empty() || uid == lastUid) return;
    const auto line = uid + "\n";
    if (::write (pipeFd, line.data(), line.size()) == (ssize_t) line.size()) lastUid = uid;
}

void OutputGuard::release()
{
    if (pid == 0) return;
    ::close (pipeFd);
    pipeFd = -1;
    for (int i = 0; i < 200; ++i)               // normally done within a few ms
    {
        const auto r = ::waitpid (pid, nullptr, WNOHANG);
        if (r == pid || (r < 0 && errno != EINTR)) break;
        ::usleep (10000);
    }
    pid = 0;
    lastUid.clear();
}
