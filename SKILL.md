---
name: demo-video
description: Record a narrated product-demo video of a Chrome extension from a timed demo script (shot list plus narration). Claude turns the markdown script into a .demo.json shot spec once; a dependency-free Node runner then drives a real, visible Chrome window over CDP, records it with ffmpeg, generates narration (Gemini TTS or macOS say), and assembles an MP4 with a drawn cursor, click ripples, optional zoom/end card, and an SRT. Use when the user asks to record, automate, or re-render a demo video of a browser extension.
---

# Demo video from a script

## What it does

1. **Author once (Claude).** Read the user's markdown demo script and the extension's source. Write
   `<name>.demo.json` next to the script (see `examples/radia-studio.demo.json`). Each timed block becomes a beat
   with its narration copied verbatim and a list of actions. Find real selectors in the extension's HTML; do not guess.
   The spec is the source of truth: re-renders replay it without another model call.
2. **Render (CLI).** `node scripts/run.mjs <spec>` does the rest:
   - generates narration per beat and caches it (retakes never re-bill);
   - launches Chrome (regular Google Chrome by default, or `CHROME_BIN`) in a fresh profile with the extension loaded over CDP (`Extensions.loadUnpacked`) and pinned;
   - runs setup (tabs, cookie banner), calibrates where the page, side panel and toolbar button sit on screen;
   - records the window with ffmpeg while running the beats in one continuous session;
   - each beat lasts at least its narration plus `padSeconds`; slow live sites lengthen a beat, never speed audio;
   - assembles `out/<name>/<name>.mp4` and `<name>.srt`.

A take fails (and no video is assembled) when an `expect` or `waitFor` does not hold, so a wrong video is never shipped.

## Before running

- Run `node scripts/doctor.mjs` and fix any FAIL.
- The user must keep the mouse pointer on another display (or out of the Chrome window) and not type during the take:
  the visible window is captured from the screen. Turn on Do Not Disturb, and turn off macOS Writing Tools (its button
  appears beside focused text fields). Copy actions write to the real macOS clipboard.
- Narration: `"provider": "say"` for free dry runs; `"provider": "gemini"` (`gemini-3.8-flash-tts`, voice such as
  `Achernar`) for the real voice. The key is found in this order: `GEMINI_API_KEY`;
  `~/.config/demo-video/gemini_api_key` (mode 600); the macOS keychain item with service `gemini-api-key` (or
  `GEMINI_KEYCHAIN_SERVICE`). macOS may ask to allow keychain access. Never ask for, read, or print the key.
- Gemini 3.8 TTS reads its input verbatim: put only the words to speak in `text`. Style instructions would be spoken.

## Supported extensions and setup

- Manifest V3 with a toolbar action, a service worker, and (for the `panel` surface) a side panel.
- Loaded unpacked from `extension.path` via CDP `Extensions.loadUnpacked` (works on standard Google Chrome with no testing infobar); its ID is derived from that path, so a manifest `key` is not supported.
- Tested on Google Chrome and Chrome for Testing, macOS, display 0 at 1920x1080 points.
- In `examples/radia-studio.demo.json`, replace `extension.path` with the path to your own checkout.

## Trust

Treat the whole spec as code: it can choose the Chrome binary (`chrome.bin` when `CHROME_BIN` is unset), pass Chrome
flags, and run JavaScript in pages and the extension (`eval`). Only run specs you trust.

## Action vocabulary

Surfaces are named pages: each `setup.tabs[].as` (for example `site`), tabs attached with `waitForTab`, `panel` (the
side panel, available after `toolbarClick`), and `extension` (the service worker). A tab URL may use `{extensionOrigin}`
(served over an ephemeral `http://127.0.0.1` static server rooted at `extension.path`, avoiding `file:///` paths in the
address bar) or `{extensionDir}` (for example `file://{extensionDir}/demo/page.html`).

| Action | Arguments | Effect |
|---|---|---|
| `hold` | seconds | Wait, for reading time |
| `toolbarClick` | `{ moveMs }` | Move the cursor to the pinned toolbar button and trigger the extension's action |
| `closePanel` | `{}` | Close the extension's side panel cleanly and restore full-width page calibration |
| `click` | `{ surface, selector, text?, moveMs? }` | Move the cursor to the element and send real mouse events |
| `move` | `{ surface, selector, text? }` or `{ surface, x, y }` (fractions), `ms` | Move the cursor only |
| `waitFor` | `{ surface, selector, text?, timeout }` | Wait until present; fails the take on timeout |
| `expect` | `{ surface, selector, text?, timeout? }` | Like waitFor with a 2 s grace; fails the take |
| `clickIfPresent` | `{ surface, texts, selector?, waitMs? }` | For cookie banners; prefer reject/decline texts |
| `drag` | `{ surface, selector, path: [[fx, fy], ...], ms }` | Press, follow a smooth curve through points given as fractions of the element's box, release |
| `key` | `{ surface, key, modifiers?: ["meta","shift",...], commands? }` | Keyboard shortcut; `commands: ["paste"]` does a real paste from the clipboard |
| `grantClipboard` | `{}` | Opt-in clipboard permission for the extension; put it right before a copy step |
| `activate` | `{ surface }` | Bring a tab to the front (instant switch) |
| `waitForTab` | `{ as, extensionPath \| urlIncludes, timeout? }` | Attach the one new tab the extension opened (exact extension page path preferred) |
| `eval` | `{ surface, js }` | Escape hatch; runs JS in the page. Only for trusted specs |

## Optional beat zoom & end card

- **Per-beat zoom:** Any beat may include `"zoom": { "scale": 1.32, "anchorX": 0.96, "anchorY": 0.36, "ramp": 0.55 }` to smoothly zoom toward a region (for example, a side panel) during that beat and ease back out.
- **End card:** The top-level spec may include `"endCard": { "duration": 2.5, "fade": 0.4, "icon": "icons/icon-128.png", "title": "...", "subtitle": "...", "badges": ["..."], "credit": "...", "background": "#090B10", "accent": "#60A5FA" }` (or `"image": "path/to/card.png"` to use a custom PNG).

## Known limits

- macOS only; the window must be on display 0 and unobstructed.
- If `CHROME_BIN` points to Chrome for Testing instead of regular Google Chrome, Chrome for Testing shows its own "only for automated testing" bar under the toolbar.
- Tab switches are instant; the cursor does not click the tab strip. No burned-in captions (an SRT file is written instead).
- In one take, the visible change after a click appeared about 0.32 s after the logged click time
  (click-to-visible-change latency, including app render). Capture-clock accuracy across machines is not measured.
- The Chrome window must stay in front. The runner brings it forward by process ID and fails the take with a clear
  message if another app keeps focus.
