# The sound device "VSC 16ch"

This is a **modified version of [BlackHole](https://github.com/ExistentialAudio/BlackHole) 0.7.1**, Copyright (C) 2019-2026
Existential Audio Inc., under the [GNU General Public License v3](LICENSE). Existential Audio does not make, support or
endorse VSC. For BlackHole itself, please go to its own page.

**What is different** (since 2026-07-10):

- Name, manufacturer, bundle identifier and factory UUID, so that it can be installed next to BlackHole. They are set as build
  flags in `scripts/build_driver.sh`; `BlackHole/BlackHole.c` is unchanged.
- 16 channels, version number 1.0.0, and macOS 14.4 or newer.
- The installer, uninstaller, pictures and manual of BlackHole are not included.

Build it with `scripts/build_driver.sh` and install it with `scripts/install_driver.sh`.
