# demo-video

Record a narrated product-demo video of a Chrome extension from a demo script.

You write (or ask Claude Code to write) a JSON shot spec once. A Node runner then:

- opens a real, visible Chrome for Testing window with your extension loaded and pinned;
- clicks, drags and types through the demo over the Chrome DevTools Protocol;
- records the window with ffmpeg;
- generates the voice-over with Gemini TTS (or macOS `say` for free test runs);
- writes an MP4 with a drawn cursor and click ripples, plus an `.srt` subtitle file.

Each take is checked as it runs. If an expected element or text does not appear, the take fails and no video is
written, so a broken demo is never saved as the final video.

The runner has no npm dependencies.

## Example

A 62-second demo of the Radia Studio extension, recorded end to end by this tool from
[`examples/radia-studio.demo.json`](examples/radia-studio.demo.json), with the Gemini `Achernar` voice. Click the
image to watch it.

[![Radia Studio demo video recorded with demo-video](docs/radia-studio-demo.jpg)](https://github.com/gadekar-pravin/demo-video/raw/main/docs/radia-studio-demo.mp4)

## Requirements

- macOS (screen capture uses AVFoundation), with the Chrome window on display 0.
- Node 20 or later.
- `ffmpeg` and `ffprobe`, with the `h264_videotoolbox` encoder (`brew install ffmpeg`).
- Chrome for Testing. Regular Google Chrome ignores `--load-extension`.

  ```bash
  npx @puppeteer/browsers install chrome@stable
  ```

  Then set `CHROME_BIN` to the binary inside the downloaded `.app`, for example
  `.../Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`.
- Screen Recording permission for the app that runs the command (Terminal, iTerm, or Claude Code's host app):
  System Settings > Privacy & Security > Screen Recording.
- For the Gemini voice, a Gemini API key (see [Narration](#narration)).

Check your setup:

```bash
node scripts/doctor.mjs
```

Fix any line marked `FAIL`. The Gemini key line only matters if you use the Gemini voice.

## Quick start

1. Clone this repo.
2. Copy `examples/radia-studio.demo.json` next to your own demo script and edit it (see
   [The shot spec](#the-shot-spec)). Set `extension.path` to your unpacked extension folder; a relative path is read
   from the spec file's folder.
3. For a free first run, set the `narration` block to `{ "provider": "say", "voice": "Samantha" }`.
4. Record:

   ```bash
   node scripts/run.mjs path/to/my-demo.demo.json
   ```

5. Open `out/<name>/<name>.mp4` next to the spec. The `.srt` file is in the same folder.

Useful options:

| Option | Effect |
|---|---|
| `--out <dir>` | Write the take somewhere other than `out/<name>/` next to the spec |
| `--beats 1,2` | Record only these beats (numbered from 1), for quick iteration |
| `--assemble-only` | Re-run only the final video assembly from the last good take |

## During a take

The runner records the real screen, so:

- Move the mouse pointer to another display, or at least off the Chrome window, and don't type until it finishes.
- Turn on Do Not Disturb so notifications don't appear in the video.
- Turn off macOS Writing Tools; its button appears beside focused text fields.
- Copy and paste steps use your real macOS clipboard.

The runner brings the Chrome for Testing window to the front by process ID. If another app keeps focus, the take
fails with a clear message.

## Using it with Claude Code

This repo is also a Claude Code skill. Link it into your skills folder:

```bash
ln -s "$PWD" ~/.claude/skills/demo-video
```

Then ask Claude Code to "record a demo video of my extension from this script" and point it at your markdown demo
script. Claude reads the script and the extension's source, writes the `.demo.json` spec with real selectors, and runs
the recorder. Later re-recordings replay the spec without another model call. `SKILL.md` holds the full instructions
Claude follows.

## The shot spec

A spec is a JSON file. `examples/radia-studio.demo.json` is a complete, working example for a 60-second video with
five beats. The main parts:

- `name`: the output name (letters, digits, `.`, `-`, `_`).
- `extension.path`: your unpacked extension folder. `extension.sidePanelPath`: its side panel page, if any.
- `window`: the size and position of the Chrome window.
- `narration`: the voice settings (see below).
- `setup.tabs`: the tabs to open before recording, each with a name (`as`) and a `url`. A URL may use
  `{extensionDir}`, for example `file://{extensionDir}/demo/page.html`.
- `beats`: the timed sections of the video. Each beat has the narration `text`, a `target` length in seconds, and a
  list of `actions`.

A beat lasts at least its `target`, and at least as long as its narration plus `padSeconds`. Narration is never sped up; a slow page makes the
beat longer instead.

Actions work on named surfaces: the setup tabs, tabs attached with `waitForTab`, `panel` (the side panel, after a
`toolbarClick`), and `extension` (the service worker).

| Action | What it does |
|---|---|
| `hold` | Wait, for reading time |
| `toolbarClick` | Move the cursor to the pinned toolbar button and open the extension |
| `click` | Move the cursor to an element and click it |
| `move` | Move the cursor only |
| `drag` | Press, follow a smooth curve through points, and release |
| `key` | Press a keyboard shortcut; `commands: ["paste"]` does a real paste |
| `grantClipboard` | Allow the extension to use the clipboard; put it right before a copy step |
| `activate` | Bring a tab to the front |
| `waitForTab` | Attach a new tab that the extension opened |
| `waitFor` | Wait until an element appears; the take fails on timeout |
| `expect` | Check that an element or text is present; the take fails if not |
| `clickIfPresent` | Click a cookie banner button if one appears (prefer "Reject" or "Decline") |
| `eval` | Run JavaScript in a page; for trusted specs only |

`SKILL.md` lists the arguments for each action.

## Narration

Two voice providers are supported:

- `say`: macOS built-in voices. Free and offline, good for test runs.

  ```json
  "narration": { "provider": "say", "voice": "Samantha" }
  ```

- `gemini`: Gemini TTS through the Gemini API, for the final video.

  ```json
  "narration": { "provider": "gemini", "model": "gemini-3.8-flash-tts", "voice": "Achernar" }
  ```

Gemini reads its input word for word, so put only the words to speak in each beat's `text`. Instructions such as
"say this cheerfully" would be spoken aloud.

The runner looks for the Gemini API key in this order:

1. the `GEMINI_API_KEY` environment variable;
2. the file `~/.config/demo-video/gemini_api_key`, which must be readable only by you (`chmod 600`);
3. a macOS keychain item with the service name `gemini-api-key` (or the name in `GEMINI_KEYCHAIN_SERVICE`). macOS
   may ask you to allow access the first time.

To store the key in the keychain (macOS prompts for the value, so it doesn't land in your shell history):

```bash
security add-generic-password -a "$USER" -s gemini-api-key -w
```

The key is sent only in the request header and is never printed or written to disk. Generated audio is cached in
`out/<name>/audio/`, so re-recording with unchanged text doesn't call the API again.

## Supported extensions

- Manifest V3, with a toolbar action and a service worker. Side panel support is optional.
- Loaded unpacked. The extension ID is derived from the folder path, so a manifest `key` is not supported.
- Tested with Chrome for Testing 153.0.8010.12 on macOS, on a 1920x1080 display.

## Known limits

- macOS only, and the Chrome window must be on display 0 and not covered.
- Chrome for Testing shows its own "only for automated testing" bar under the toolbar.
- Tab switches are instant; the cursor doesn't click the tab strip.
- Subtitles are a separate `.srt` file, not burned into the video.

## Security

Treat a spec like code. It can choose the Chrome binary and its flags, and its `eval` actions run JavaScript in
pages and in the extension. Only run specs you trust.

## Files

| Path | Purpose |
|---|---|
| `scripts/run.mjs` | Main runner: launch, calibrate, record, assemble |
| `scripts/doctor.mjs` | Prerequisite checks |
| `scripts/cdp.mjs` | Minimal Chrome DevTools Protocol client |
| `scripts/capture.mjs` | Screen capture and on-screen calibration |
| `scripts/tts.mjs` | Narration providers and audio cache |
| `scripts/assemble.mjs` | Final MP4 and SRT |
| `scripts/png.mjs` | Cursor and click-ripple images |
| `examples/radia-studio.demo.json` | Complete example spec |
| `docs/` | Example video and its poster image |
| `SKILL.md` | Instructions for Claude Code |
| `NOTES.md` | Development status log |

## License

MIT. See [LICENSE](LICENSE).
