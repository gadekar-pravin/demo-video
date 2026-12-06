// macOS screen capture of one window region with ffmpeg (AVFoundation).
// Needs Screen Recording permission for the app that runs this script.
import { execFileSync, spawn } from 'node:child_process';

export function findScreenDevice(displayIndex = 0) {
  let out = '';
  try {
    execFileSync('ffmpeg', ['-hide_banner', '-f', 'avfoundation', '-list_devices', 'true', '-i', ''], { stdio: 'pipe' });
  } catch (e) { out = String(e.stderr || ''); }
  const m = out.match(new RegExp(`\\[(\\d+)\\] Capture screen ${displayIndex}\\b`));
  if (!m) throw new Error(`No AVFoundation device "Capture screen ${displayIndex}". Is Screen Recording allowed?`);
  return m[1];
}

// region: window bounds in points; scale: device pixel ratio of the display.
const cropFilter = (region, scale, outW, outH) => {
  const even = (n) => Math.floor(n / 2) * 2;
  return `crop=${even(region.width * scale)}:${even(region.height * scale)}:${Math.round(region.left * scale)}:${Math.round(region.top * scale)},scale=${outW}:${outH}`;
};

const baseInput = (device) => ['-hide_banner', '-f', 'avfoundation', '-pixel_format', 'nv12', '-capture_cursor', '0', '-framerate', '30', '-i', `${device}:none`];

// Grab a single RGB frame of the region at 1 px per point.
export function grabFrame({ device, region, scale }) {
  const buf = execFileSync('ffmpeg', [
    ...baseInput(device), '-frames:v', '1', '-vf', cropFilter(region, scale, region.width, region.height),
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
  return { width: region.width, height: region.height, data: buf };
}

// Find the centre of a block of pure magenta (#FF00FF) pixels in a frame.
export function findMarker(frame, within) {
  const { width, height, data } = frame;
  const x0 = within?.x0 ?? 0, x1 = within?.x1 ?? width, y0 = within?.y0 ?? 0, y1 = within?.y1 ?? height;
  let sx = 0, sy = 0, n = 0, minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = (y * width + x) * 3;
    if (data[i] > 225 && data[i + 1] < 40 && data[i + 2] > 225) { sx += x; sy += y; n++; minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); }
  }
  if (n < 4) return null;
  return { cx: sx / n, cy: sy / n, minX, minY, maxX, maxY, n };
}

// All separate magenta blobs in a frame (4-connected), largest first.
// Pass `baseline` (same region, markers hidden) to keep only blobs that newly appeared.
export function findBlobs(frame, { minPixels = 6, maxPixels = 4000, baseline } = {}) {
  const { width, height, data } = frame;
  const mag = (d, i) => d[i] > 170 && d[i + 1] < 60 && d[i + 2] > 170;
  const isM = (i) => mag(data, i) && !(baseline && mag(baseline.data, i));
  const seen = new Uint8Array(width * height);
  const blobs = [];
  for (let p = 0; p < width * height; p++) {
    if (seen[p] || !isM(p * 3)) continue;
    const stack = [p]; seen[p] = 1;
    let n = 0, minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
    while (stack.length) {
      const q = stack.pop(); const x = q % width, y = (q - x) / width;
      n++; minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
      for (const r of [q - 1, q + 1, q - width, q + width]) {
        if (r < 0 || r >= width * height || seen[r]) continue;
        if (Math.abs((r % width) - x) > 1) continue;
        if (isM(r * 3)) { seen[r] = 1; stack.push(r); }
      }
    }
    if (n >= minPixels && n <= maxPixels) blobs.push({ n, minX, minY, maxX, maxY, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 });
  }
  return blobs.sort((a, b) => b.n - a.n);
}

// Start a continuous recording. `started` resolves once the first frame is written, with the
// wall-clock time ffmpeg reported it (within the 0.1 s stats period); it rejects if ffmpeg exits
// first or no frame arrives within startTimeoutMs. `exited` settles when ffmpeg ends, for any reason.
export function startRecording({ device, region, scale, outPath, outW, outH, startTimeoutMs = 15000 }) {
  const args = [
    ...baseInput(device),
    '-vf', cropFilter(region, scale, outW, outH),
    '-c:v', 'h264_videotoolbox', '-b:v', '16M', '-fps_mode', 'cfr', '-r', '30',
    '-stats_period', '0.1', '-y', outPath,
  ];
  const proc = spawn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'pipe'] });
  let log = '';
  let stopping = false;
  const exited = new Promise((resolve) => {
    proc.on('error', (e) => resolve({ code: -1, error: e.message }));
    proc.on('exit', (code, signal) => resolve({ code, signal }));
  });
  proc.stdin.on('error', () => {});
  const started = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`ffmpeg wrote no frame within ${startTimeoutMs} ms: ${log.slice(-400)}`)), startTimeoutMs);
    proc.stderr.on('data', (d) => {
      const s = d.toString();
      log = (log + s).slice(-4000);
      const m = s.match(/frame=\s*(\d+)/);
      if (m && Number(m[1]) >= 1) { clearTimeout(timer); resolve(Date.now()); }
    });
    exited.then((r) => { clearTimeout(timer); reject(new Error(`ffmpeg exited before recording (${r.code ?? r.signal}): ${r.error || log.slice(-400)}`)); });
  });
  started.catch(() => {});
  // Unexpected end while recording: lets the runner fail the take.
  const failed = exited.then((r) => (stopping ? null : new Error(`ffmpeg stopped during the take (${r.code ?? r.signal}): ${log.slice(-400)}`)));
  const stop = async (timeoutMs = 10000) => {
    stopping = true;
    if (proc.exitCode === null && proc.signalCode === null) {
      try { proc.stdin.write('q'); proc.stdin.end(); } catch {}
      const t = setTimeout(() => proc.kill('SIGKILL'), timeoutMs);
      const r = await exited; clearTimeout(t);
      if (r.code !== 0) throw new Error(`ffmpeg did not finish cleanly (${r.code ?? r.signal}): ${log.slice(-400)}`);
      return r;
    }
    return exited;
  };
  return { started, stop, exited, failed, log: () => log };
}
