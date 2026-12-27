# Contributing to VSC

Bug reports, ideas and pull requests are welcome. For anything larger, please open an issue first.

**Reporting a problem:** say which macOS, which Mac and which output device, what you did and what you heard. Settings > About shows
the version of VSC.

## Rules the project won't bend

1. **Nothing leaves the Mac.** No analytics, no crash reporters, no server.
2. **The microphone never reaches the output by itself.**
3. **The audio thread never waits.** No locks, no memory from the system, no files.
4. **No measured-looking numbers that weren't measured.** Say with what and how.
5. **Licences.** Every new dependency needs an entry in `scripts/collect_licenses.sh`, and a licence that fits the AGPL v3.
6. **Short, simple texts** in the interface. A little hint is enough.

## Before a pull request

```sh
scripts/build_engine.sh && ctest --test-dir engine/build
cd webui && npx playwright test
```

[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) explains the parts, the API and the test switches. Never force-quit an engine that hangs while it
opens a sound device; the reason is there, too.

By contributing you agree that your contribution is licensed under the GNU AGPL v3 or later, and that the author of VSC may also
publish it under other licences.
