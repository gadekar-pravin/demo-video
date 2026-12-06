#!/usr/bin/env node
// Check the prerequisites for recording a demo. Prints no secrets.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { defaultChromeBin } from './cdp.mjs';
import { findScreenDevice } from './capture.mjs';
import { geminiKey, KEY_FILE, KEYCHAIN_SERVICE, keychainItemExists } from './tts.mjs';

const checks = [];
const check = (name, fn) => { try { const r = fn(); checks.push([true, name, r || 'ok']); } catch (e) { checks.push([false, name, e.message]); } };

check('Node 20+', () => { const v = Number(process.versions.node.split('.')[0]); if (v < 20) throw new Error(`found ${process.version}`); return process.version; });
check('macOS', () => { if (process.platform !== 'darwin') throw new Error('screen capture currently needs macOS'); });
check('ffmpeg', () => String(execFileSync('ffmpeg', ['-version'])).split('\n')[0]);
check('ffprobe', () => { execFileSync('ffprobe', ['-version']); });
check('ffmpeg h264_videotoolbox', () => { if (!String(execFileSync('ffmpeg', ['-hide_banner', '-encoders'])).includes('h264_videotoolbox')) throw new Error('missing'); });
check('Screen capture device', () => `device ${findScreenDevice(0)} (Screen Recording permission is needed for the app running this)`);
check('Chrome binary', () => {
  const b = process.env.CHROME_BIN || defaultChromeBin();
  if (!b) throw new Error('not found. Install Google Chrome or set CHROME_BIN to a Chrome binary');
  if (!existsSync(b)) throw new Error(`not found: ${b}`);
  return `${String(execFileSync(b, ['--version'])).trim()} (${process.env.CHROME_BIN ? 'CHROME_BIN' : 'default'})`;
});
check('say (dry-run narration)', () => { execFileSync('which', ['say']); });
check('GEMINI_API_KEY', () => {
  if (geminiKey({ useKeychain: false })) return 'found (environment or key file)';
  if (keychainItemExists()) return `keychain item "${KEYCHAIN_SERVICE}" found (read at render time)`;
  throw new Error(`not found: set GEMINI_API_KEY, create ${KEY_FILE}, or add keychain service "${KEYCHAIN_SERVICE}" (needed only for "provider": "gemini")`);
});

for (const [ok, name, msg] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${msg}`);
process.exit(checks.some(([ok, name]) => !ok && name !== 'GEMINI_API_KEY') ? 1 : 0);
