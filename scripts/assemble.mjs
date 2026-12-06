// Turn capture.mp4 + timeline.json + narration WAVs into the final MP4 and an SRT.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, renameSync, rmSync } from 'node:fs';
import { join, resolve, isAbsolute } from 'node:path';
import { writeCursorPng, writeRipplePng } from './png.mjs';

const fmtSrt = (s) => {
  const ms = Math.max(0, Math.round(s * 1000));
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};

export function assemble(outDir, { output = { width: 1920, height: 1080, background: '0x111214' } } = {}) {
  const tlPath = join(outDir, 'timeline.json');
  if (!existsSync(tlPath)) throw new Error(`No completed take in ${outDir} (timeline.json missing). Record one first.`);
  const tl = JSON.parse(readFileSync(tlPath, 'utf8'));
  if (tl.error || !tl.end || !tl.beats?.length) throw new Error('The last take did not complete; not assembling it.');
  // These values are interpolated into ffmpeg's filter grammar, so accept only plain numbers and colours.
  const W = Number(output.width), H = Number(output.height), bg = String(output.background);
  if (!Number.isInteger(W) || !Number.isInteger(H) || W < 16 || H < 16 || W > 7680 || H > 4320) throw new Error('output width/height must be integers');
  if (!/^(0x[0-9a-fA-F]{6}|#[0-9a-fA-F]{6}|[a-zA-Z]+)$/.test(bg)) throw new Error('output.background must be a colour like 0x111214');
  const start = tl.beats[0].start;            // trim the pre-roll before beat 1
  const end = tl.end;
  const total = end - start;

  const cursor = writeCursorPng(join(outDir, 'cursor.png'), 30);
  const ripple = writeRipplePng(join(outDir, 'ripple.png'), 46);

  // sendcmd: move the cursor every frame it moves; show the ripple briefly at each click.
  const cmds = [];
  for (const k of tl.cursor) {
    const t = k.t - start;
    if (t < 0) continue;
    cmds.push(`${t.toFixed(3)} overlay@cur x ${Math.round(k.x - cursor.hotX)}, overlay@cur y ${Math.round(k.y - cursor.hotY)};`);
  }
  for (const c of tl.clicks) {
    const t = c.t - start;
    if (t < 0) continue;
    cmds.push(`${t.toFixed(3)} overlay@rip x ${Math.round(c.x - ripple.w / 2)}, overlay@rip y ${Math.round(c.y - ripple.h / 2)};`);
    cmds.push(`${(t + 0.35).toFixed(3)} overlay@rip x -500, overlay@rip y -500;`);
  }
  cmds.sort((a, b) => parseFloat(a) - parseFloat(b));
  writeFileSync(join(outDir, 'overlay.cmd'), cmds.join('\n') + '\n');

  const first = tl.cursor.find((k) => k.t >= start) || tl.cursor[0];
  const padY = Math.floor((H - tl.frame.height) / 2);
  const padX = Math.floor((W - tl.frame.width) / 2);
  // ffmpeg runs with outDir as its working directory so no path is embedded in the filter graph.
  const inputs = ['-ss', start.toFixed(3), '-i', 'capture.mp4', '-loop', '1', '-i', 'cursor.png', '-loop', '1', '-i', 'ripple.png'];
  const audio = tl.beats.filter((b) => b.audio);
  for (const b of audio) inputs.push('-i', isAbsolute(b.audio) ? b.audio : resolve(outDir, b.audio));

  let fc = `[0:v]setpts=PTS-STARTPTS,sendcmd=f=overlay.cmd[v0];` +
    `[2:v]format=rgba[rip];[1:v]format=rgba[cur];` +
    `[v0][rip]overlay@rip=x=-500:y=-500:eval=frame[v1];` +
    `[v1][cur]overlay@cur=x=${Math.round(first.x - cursor.hotX)}:y=${Math.round(first.y - cursor.hotY)}:eval=frame[v2];` +
    `[v2]pad=${W}:${H}:${padX}:${padY}:color=${bg},format=yuv420p[vout]`;
  if (audio.length) {
    audio.forEach((b, i) => {
      const ms = Math.round((b.start - start) * 1000);
      fc += `;[${3 + i}:a]adelay=${ms}|${ms}[a${i}]`;
    });
    fc += `;${audio.map((_, i) => `[a${i}]`).join('')}amix=inputs=${audio.length}:normalize=0:duration=longest,apad[aout]`;
  }
  const outFile = join(outDir, `${tl.name}.mp4`);
  const partFile = `${tl.name}.part.mp4`;
  try {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...inputs,
    '-filter_complex', fc, '-map', '[vout]', ...(audio.length ? ['-map', '[aout]', '-c:a', 'aac', '-b:a', '192k'] : []),
    '-t', total.toFixed(3), '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-r', '30', '-movflags', '+faststart', partFile],
  { stdio: 'inherit', cwd: outDir });
  } catch (e) { rmSync(join(outDir, partFile), { force: true }); throw e; }
  // Replace the previous video only after a successful encode.
  renameSync(join(outDir, partFile), outFile);

  const srt = tl.beats.filter((b) => b.text).map((b, i) =>
    `${i + 1}\n${fmtSrt(b.start - start)} --> ${fmtSrt(b.start - start + (b.audioDuration || b.duration))}\n${b.text}\n`).join('\n');
  writeFileSync(join(outDir, `${tl.name}.srt`), srt);
  return { outFile, total };
}
