# Status (2026-12-06, end of day)

## Where things stand

- The Radia Studio video records end to end in regular Google Chrome 158: all 5 beats, every `expect` passing,
  Gemini `gemini-3.8-flash-tts` voice `Achernar`, a zoom on the side panel and an end card. Latest take:
  `examples/out/radia-studio/radia-studio.mp4` (53.6 s, 1920x1080); each beat runs about 0.45 s past its narration.
- The repo is public at https://github.com/gadekar-pravin/demo-video (branch `main`, MIT license), with a
  description and topics. It is also linked as a Claude Code skill: `~/.claude/skills/demo-video` points here.
- `README.md` is written for colleagues: requirements, quick start, the shot spec, narration and key setup, known
  limits. It embeds the example video through a GitHub user-attachments URL, because GitHub does not play MP4 files
  stored in a repo. `docs/radia-studio-demo.mp4` stays in the repo as the download link.

## Open items

- Tab switches are instant; the cursor doesn't click the tab strip.
- Gemini 3.8 TTS has no separate style field, and style text in the input is spoken, so delivery can't be directed yet.
- Not yet tried on a second machine or by a colleague; the README install steps are unverified on a fresh setup.
- If the example video is re-recorded, upload the new MP4 through GitHub's README editor to get a new
  user-attachments URL, and replace `docs/radia-studio-demo.mp4`.
- The end card and zoom have only been tried with the Radia Studio spec.

## History (2026-12-06)

- Milestone 1 (beats 1-2, stripe.com, `say` voice): a good 23.14 s take. Toolbar click, side panel clicks, cursor
  and ripple overlay, narration-driven timing, SRT.
- Round-6 review fixes:
  - ffmpeg recorder lifecycle;
  - a unique temp profile per take;
  - atomic outputs, with `timeline.failed.json` for failed takes;
  - ffmpeg runs in `outDir` with no paths in the filter graph;
  - spec name validation;
  - calibration by comparing frames with markers off and on.

  On failure, Chrome and ffmpeg exit and the previous good MP4 is kept.
- Calibration focus issue resolved. `osascript 'tell application "Google Chrome for Testing" to activate'` resolved
  to the user's regular Google Chrome. It was replaced by `ensureFrontmost()`: JXA `NSRunningApplication` activation
  by PID, checked with System Events. It runs before each calibration attempt and before recording. The toolbar is
  re-measured just before recording, because Chrome's "Sign in" pill collapses and shifts the icons.
- Beats 3-5 added:
  - new actions: drag, key, activate, waitForTab;
  - Cmd+Z and Cmd+Shift+Z in Studio;
  - Copy CSS;
  - a real Cmd+V paste;
  - both frame sizes.
- Round-7 review fixes:
  - clipboard permission is opt-in (`grantClipboard`);
  - `waitForTab` matches the exact extension page and fails on duplicates;
  - `{extensionDir}` uses `pathToFileURL`.
- Gemini voice: the key comes from the keychain service `gemini-api-key`. Style text was spoken verbatim, so it was
  removed from the request.
- `DEMO_DEBUG` calibration logging removed from `run.mjs` (deletion only; checked with `node --check`, no new take).
- Git: initialised and committed, pushed to GitHub, then made public with the README, license, description, topics
  and the embedded example video.
- Regular Chrome (commit `a62078e`): the runner now defaults to `/Applications/Google Chrome.app` and loads the
  extension with CDP `Extensions.loadUnpacked` (needs `--enable-unsafe-extension-debugging`), so the Chrome for
  Testing infobar is gone. `CHROME_BIN` still overrides. Also added `{extensionOrigin}` (a temporary 127.0.0.1
  server for extension pages), a per-beat `zoom`, an `endCard`, and the `closePanel` action. Re-recorded the example
  video (53.6 s) with these.
