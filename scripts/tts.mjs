// Narration providers. Each returns a 24 kHz mono 16-bit WAV at outPath.
// Audio is cached by a hash of provider, model, voice and text, so retakes never re-bill.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync, renameSync, readFileSync, statSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

export function audioDuration(path) {
  const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path]);
  return parseFloat(String(out).trim());
}

function pcmToWav(pcm, sampleRate = 24000, channels = 1, bits = 16) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(sampleRate, 24); h.writeUInt32LE((sampleRate * channels * bits) / 8, 28);
  h.writeUInt16LE((channels * bits) / 8, 32); h.writeUInt16LE(bits, 34);
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

function normalizeWav(inPath, outPath) {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', inPath, '-ar', '24000', '-ac', '1', '-c:a', 'pcm_s16le', outPath]);
}

// macOS `say`: free, offline, for dry runs.
async function sayProvider({ text, voice = 'Samantha', rate = 180 }, outPath) {
  const aiff = outPath.replace(/\.wav$/, '.aiff');
  execFileSync('say', ['-v', voice, '-r', String(rate), '-o', aiff, text]);
  try { normalizeWav(aiff, outPath); } finally { rmSync(aiff, { force: true }); }
}

// The key comes from, in order: GEMINI_API_KEY; ~/.config/demo-video/gemini_api_key (mode 600); the macOS
// keychain item whose service is GEMINI_KEYCHAIN_SERVICE (default "gemini-api-key"). It is read only when
// needed, kept in memory, sent only in the x-goog-api-key header, and never printed or logged.
export const KEY_FILE = join(homedir(), '.config', 'demo-video', 'gemini_api_key');
export const KEYCHAIN_SERVICE = process.env.GEMINI_KEYCHAIN_SERVICE || 'gemini-api-key';
let cachedKey = null;
export function geminiKey({ useKeychain = true } = {}) {
  if (cachedKey) return cachedKey;
  if (process.env.GEMINI_API_KEY) return (cachedKey = process.env.GEMINI_API_KEY.trim());
  if (existsSync(KEY_FILE)) {
    if (statSync(KEY_FILE).mode & 0o077) throw new Error(`${KEY_FILE} is readable by other users; run: chmod 600 ${KEY_FILE}`);
    return (cachedKey = readFileSync(KEY_FILE, 'utf8').trim());
  }
  if (useKeychain && process.platform === 'darwin') {
    try {
      // -w prints only the secret to our pipe; stderr is discarded. macOS may ask the user to allow access.
      const k = String(execFileSync('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-w'], { stdio: ['ignore', 'pipe', 'ignore'] })).trim();
      if (k) return (cachedKey = k);
    } catch {}
  }
  return '';
}

// True if a keychain item exists, without reading its secret (no prompt).
export function keychainItemExists() {
  try { execFileSync('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE], { stdio: 'ignore' }); return true; } catch { return false; }
}

// Gemini TTS through the Gemini API generateContent endpoint.
// Gemini 3.8 TTS reads its input verbatim, so style instructions cannot be prepended to the text
// (they would be spoken). Only the text is sent.
async function geminiProvider({ text, voice = 'Kore', model = 'gemini-3.8-flash-tts' }, outPath) {
  const key = geminiKey();
  if (!key) throw new Error(`No Gemini key: set GEMINI_API_KEY, create ${KEY_FILE} (mode 600), or add a keychain item with service "${KEYCHAIN_SERVICE}". Or use "provider": "say" for a dry run.`);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      contents: [{ parts: [{ text }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
      },
    }),
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 300).replace(/\s+/g, ' ');
    throw new Error(`Gemini TTS failed: HTTP ${res.status}: ${body}`);
  }
  const json = await res.json();
  const part = json.candidates?.[0]?.content?.parts?.find((p) => p.inlineData);
  if (!part) throw new Error('Gemini TTS returned no audio part.');
  const bytes = Buffer.from(part.inlineData.data, 'base64');
  const mime = part.inlineData.mimeType || '';
  const isWav = bytes.subarray(0, 4).toString('ascii') === 'RIFF';
  const rate = Number((mime.match(/rate=(\d+)/) || [])[1]) || 24000;
  const tmp = outPath.replace(/\.wav$/, '.raw.wav');
  writeFileSync(tmp, isWav ? bytes : pcmToWav(bytes, rate));
  try { normalizeWav(tmp, outPath); } finally { rmSync(tmp, { force: true }); }
}

const providers = { say: sayProvider, gemini: geminiProvider };

export async function narrate(narration, text, cacheDir) {
  const { provider = 'say' } = narration;
  const fn = providers[provider];
  if (!fn) throw new Error(`Unknown narration provider "${provider}". Use one of: ${Object.keys(providers).join(', ')}`);
  mkdirSync(cacheDir, { recursive: true });
  const hash = createHash('sha256')
    .update(JSON.stringify({ provider, model: narration.model, voice: narration.voice, rate: narration.rate, text }))
    .digest('hex').slice(0, 16);
  const outPath = join(cacheDir, `${provider}-${hash}.wav`);
  if (!existsSync(outPath)) {
    const tmp = outPath.replace(/\.wav$/, '.part.wav');
    await fn({ ...narration, text }, tmp);
    renameSync(tmp, outPath);
  }
  return { path: outPath, duration: audioDuration(outPath), cached: true };
}
