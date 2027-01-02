# Uploading the Firefox add-on to Mozilla

In the store since January 2027: <https://addons.mozilla.org/firefox/addon/vsc-tab-control/>. Version 1.2.0 there has the same code as the add-on in VSC 1.5.0.

File: `release/VSC-tab-control-firefox-<version>.zip`, made by `scripts/build_release.sh`.
Page: <https://addons.mozilla.org/developers/addon/submit/>. The account is free.

1. **Where it is published.**
   - *On this site*: public in the store. A person at Mozilla may test it, and needs VSC for that, so
     VSC has to be downloadable first.
   - *On your own*: Mozilla only signs the file. Nobody finds it, but Firefox keeps it after a restart.
2. Upload the zip. Compatible with **Firefox** only, not Firefox for Android. It needs Firefox 142: from there on the key about
   data collection is known everywhere, also on Android, and Mozilla's check has nothing to warn about.
3. Minified or generated code: **No**.
4. Fill in the texts below. The email address and your profile name are visible to everyone.
5. Firefox updates the add-on by itself once the store has approved it. To put a signed one into VSC as well: download the
   `.xpi`, save it as `signed/firefox.xpi` and run `scripts/build_release.sh`. The button in VSC then installs that one.
   If the unsigned one is loaded, restart Firefox afterwards, or two of them are at work.

Mozilla takes each version number once. For the next upload, raise it in `firefox-extension/manifest.json`.

## Name

VSC Tab Control

## Summary (at most 250 characters)

Volume, mute, play/pause and a level meter for every Firefox tab, in the mixer of VSC, an audio control app for macOS and Linux. It does nothing without VSC.

## Description

VSC is a free, open source app for macOS and Linux that sits between your apps and your loudspeakers or headphones: EQ, routing, and a volume for each app. Browsers mix all tabs into one signal, so VSC alone can only control Firefox as a whole. This add-on gives it every tab.

In the Apps view of VSC you get, for each tab with sound:

- Volume and mute
- Play and pause
- A level meter
- Title, artist and cover, if the page provides them
- Ducking: a tab gets quieter while another tab or app plays
- One click to jump to the tab

You need VSC on the same computer: https://github.com/fxk3ng/VSC/releases/latest

Good to know: the volume of a tab can be turned down, not above 100 %. Sound that a page makes without a video or audio element (some games) can be muted, but not turned down.

## Category, licence

Photos, Music & Videos. GNU Affero General Public License v3.0.

## Privacy policy

VSC Tab Control sends data only to the VSC app on your own computer, at the address 127.0.0.1:8777. Nothing is sent to the developer or to anyone else, and there is no tracking.

What is sent, for tabs that contain audio or video: title, address and icon of the page; title, artist, album and cover address of what is playing, if the page provides them; whether it plays or is muted; its volume and its level. For all other tabs, only the number Firefox uses for the tab, so that VSC knows which ones are still open. Sound is never recorded or sent, only how loud it is.

What it is for: showing and controlling the tabs in VSC. The add-on stores nothing, and VSC keeps the list of tabs in memory only, until it quits.

To show the icon of a page, the add-on loads it from the address that page names.

If you switch on network access in VSC, devices that you have paired with it can see the list of tabs, too. VSC has this off by default.

Tabs in private windows are only included if you allow the add-on in private windows. Firefox has this off by default.

## Notes to the reviewer

The add-on is the counterpart of VSC, an app for macOS 14.4 or later and for Linux. Without the app it tries to reach http://127.0.0.1:8777 once a second and changes nothing in any page.

To test: install VSC from https://github.com/fxk3ng/VSC/releases/latest, open it, open Apps, and play a video in Firefox. The tab appears below Firefox with volume, mute, play/pause and level.

Permissions:
- <all_urls>: media can be on any site. The add-on sets the volume of video and audio elements, pauses them, reads the Media Session metadata, and measures the level (meter.js, with captureStream; it only listens while several tabs play, and only measures while the mixer is open).
- tabs: title, address and audible/muted state for the list, and to mute or select a tab.
- http://127.0.0.1:8777/*: the only address data is sent to.

tabs.executeScript is used with code strings that are part of background.js. No code is loaded from anywhere. The commands from VSC are a fixed list: playpause, volume, mute, activate. All code is written by hand; nothing is minified or generated. Source: https://github.com/fxk3ng/VSC
