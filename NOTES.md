# Status (2026-12-06)

## Working

- End-to-end milestone 1 (beats 1-2, stripe.com, `say` voice) produced a good take:
  `examples/out/radia-studio-m1/radia-studio-m1.mp4` (23.14 s, 1920x1080).
- Toolbar click, side panel clicks, cursor and ripple overlay, narration-driven timing, SRT.
- Round-6 review fixes applied and checked:
  - recorder lifecycle: early ffmpeg failure rejects in about 0.3 s, and `stop()` resolves;
  - a unique temp profile for each take, removed at the end;
  - atomic `capture.part.mp4` -> `capture.mp4`, timeline published only for complete takes, `timeline.failed.json` otherwise;
  - atomic final encode;
  - ffmpeg runs in `outDir` with no paths in the filter graph; output width, height and colour are validated;
  - spec name is validated;
  - audio paths in the timeline are relative to the take;
  - calibration compares frames with markers off and on (baseline diff).
- On failure, Chrome and ffmpeg exit (checked: zero processes left), and the previous good MP4 is preserved.

## Resolved 2026-12-06 (afternoon): calibration focus issue

`ensureFrontmost()` runs before each calibration attempt and before recording. Three takes passed in a row, and the window shows as active on camera.

## Earlier diagnosis

- Calibration fails intermittently in `locateIcon()` because the Chrome for Testing window loses focus. An inactive
  window stops repainting the action badge (traffic lights turn grey).
- Root cause found: the earlier `osascript 'tell application "Google Chrome for Testing" to activate'` resolves to
  the user's REGULAR Google Chrome (bundle `com.google.Chrome`). It brought that window to the front. Removed.
- Replaced with `ensureFrontmost()` in `run.mjs`: a JXA `NSRunningApplication.activateWithOptions` call by PID,
  verified via System Events. macOS sometimes refuses activation from a background process. The last take still
  failed in `locateIcon`, and it hasn't been diagnosed whether focus or something else was the cause.
- Next steps:
  1. Run with `DEMO_DEBUG=1` and check the "badge try" logs and `debug-top.raw`.
  2. If focus is the cause, consider not calibrating the toolbar after the reset step. Instead, reuse the first
     calibration and wait for Chrome's "Sign in" pill to collapse before the first measurement. The pill shifts the
     icons; `signin.allowed=false` did not remove it. Also try a pref or flag to disable that promo.
  3. Remove the `DEMO_DEBUG` logging once the issue is stable.

## Not done yet

- Gemini 3.8 TTS: the provider is written but untested (no `GEMINI_API_KEY`). The spec has a `narrationGemini`
  block to swap in.
- Chrome for Testing shows an "only for automated testing" infobar; `--test-type` didn't remove it.
- The folder is not a git repo yet; nothing is committed.

## 2026-12-06 evening: full 60-second take

`examples/out/radia-studio/radia-studio.mp4` (61.1 s) covers all 5 beats. These actions were added and checked with `expect`: drag, key, activate, waitForTab; Cmd+Z and Cmd+Shift+Z in Studio; Copy CSS; a real Cmd+V paste; both frame sizes. The narration is still the `say` voice.
Round-7 review fixes: clipboard permission is now opt-in (`grantClipboard` action, right before the copy step); `waitForTab` matches the exact extension page and fails on duplicate matches; `{extensionDir}` uses `pathToFileURL`. Re-recorded with every expect passing (61.1 s).

Next: `git init` and commit when ready.

Gemini voice works (2026-12-06): `gemini-3.8-flash-tts` with voice Achernar via the Gemini API; the key comes from keychain service `gemini-api-key`. Style text is spoken verbatim, so it was removed. Full take is 61.7 s, and narration starts within 0.01 s of each beat.
