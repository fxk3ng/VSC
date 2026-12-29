// quit_app <pid>: asks an app to quit, as the desktop does at the end of a session.
#include <signal.h>
#include <stdlib.h>

int main (int argc, char** argv)
{
    return argc == 2 && kill ((pid_t) atoi (argv[1]), SIGTERM) == 0 ? 0 : 1;
}
