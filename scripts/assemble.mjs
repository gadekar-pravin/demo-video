// Turn capture.mp4 + timeline.json + narration WAVs into the final MP4 and an SRT.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, renameSync, rmSync, copyFileSync } from 'node:fs';
import { join, resolve, isAbsolute } from 'node:path';
import { writeCursorPng, writeRipplePng } from './png.mjs';

const fmtSrt = (s) => {
  const ms = Math.max(0, Math.round(s * 1000));
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

function parseHexRgb(hex, fallback = [9, 11, 16]) {
  const m = String(hex || '').trim().match(/^#?([0-9a-fA-F]{6})$/);
  if (!m) return fallback;
  const v = parseInt(m[1], 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

// Generic macOS AppKit end-card renderer (zero dependencies, zero shell interpolation).
function renderEndCardPng(outDir, endCard, W, H, { extDir, specDir } = {}) {
  const outPng = join(outDir, 'endcard.png');
  if (endCard.image) {
    const src = isAbsolute(endCard.image) ? endCard.image : resolve(specDir || outDir, endCard.image);
    if (!existsSync(src)) throw new Error(`endCard.image not found: ${src}`);
    copyFileSync(src, outPng);
    return outPng;
  }

  let iconPath = null;
  if (endCard.icon) {
    const candidates = isAbsolute(endCard.icon)
      ? [endCard.icon]
      : [resolve(extDir || outDir, endCard.icon), resolve(specDir || outDir, endCard.icon)];
    iconPath = candidates.find((p) => existsSync(p)) || null;
  }

  const cfgPath = join(outDir, 'endcard.spec.json');
  writeFileSync(cfgPath, JSON.stringify({
    width: W,
    height: H,
    bg: parseHexRgb(endCard.background, [9, 11, 16]),
    accent: parseHexRgb(endCard.accent, [96, 165, 250]),
    icon: iconPath,
    title: String(endCard.title || ''),
    subtitle: String(endCard.subtitle || ''),
    badges: Array.isArray(endCard.badges) ? endCard.badges.slice(0, 5).map(String) : [],
    credit: String(endCard.credit || ''),
  }));

  const jxa = `
ObjC.import('Foundation');
ObjC.import('AppKit');

function run(argv) {
  var cfgPath = argv[0];
  var outPath = argv[1];
  var raw = $.NSString.stringWithContentsOfFileEncodingError(cfgPath, $.NSUTF8StringEncoding, null);
  var cfg = JSON.parse(ObjC.unwrap(raw));
  var W = cfg.width, H = cfg.height;
  var cx = W / 2;

  var rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
    null, W, H, 8, 4, true, false, $.NSCalibratedRGBColorSpace, 0, 0
  );
  var ctx = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep);
  $.NSGraphicsContext.setCurrentContext(ctx);
  ctx.imageInterpolation = $.NSImageInterpolationHigh;

  function rgba(rgb, a) {
    return $.NSColor.colorWithCalibratedRedGreenBlueAlpha(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, a);
  }

  // Solid background
  rgba(cfg.bg, 1.0).setFill;
  $.NSBezierPath.fillRect($.NSMakeRect(0, 0, W, H));

  // Soft radial accent glow behind centre (wide 4-stop falloff so no hard outer rim is visible)
  var grad = $.NSGradient.alloc.initWithColors($([rgba(cfg.accent, 0.18), rgba(cfg.accent, 0.07), rgba(cfg.accent, 0.015), rgba(cfg.bg, 0.0)]));
  var glowR = W * 0.56;
  var glowRect = $.NSMakeRect(cx - glowR, H * 0.54 - glowR, glowR * 2, glowR * 2);
  grad.drawInBezierPathRelativeCenterPosition($.NSBezierPath.bezierPathWithOvalInRect(glowRect), $.NSMakePoint(0, 0));

  // Subtle concentric hairline rings for visual depth
  for (var rIdx = 0; rIdx < 3; rIdx++) {
    var rad = 210 + rIdx * 95;
    var ring = $.NSBezierPath.bezierPathWithOvalInRect($.NSMakeRect(cx - rad, H * 0.54 - rad, rad * 2, rad * 2));
    ring.lineWidth = 1.2;
    rgba(cfg.accent, 0.10 - rIdx * 0.025).setStroke;
    ring.stroke;
  }

  function makeAttrs(size, weight, color) {
    var font = weight === 'bold'
      ? $.NSFont.systemFontOfSizeWeight(size, $.NSFontWeightBold)
      : (weight === 'medium' ? $.NSFont.systemFontOfSizeWeight(size, $.NSFontWeightMedium) : $.NSFont.systemFontOfSizeWeight(size, $.NSFontWeightRegular));
    return $.NSDictionary.dictionaryWithObjectsForKeys(
      $([font, color]),
      $([$.NSFontAttributeName, $.NSForegroundColorAttributeName])
    );
  }

  function drawCentered(text, y, attrs) {
    if (!text) return;
    var ns = $.NSString.stringWithString(text);
    var sz = ns.sizeWithAttributes(attrs);
    ns.drawAtPointWithAttributes($.NSMakePoint(cx - sz.width / 2, y), attrs);
  }

  // Optional extension icon badge
  var titleY = H * 0.52;
  if (cfg.icon) {
    var img = $.NSImage.alloc.initWithContentsOfFile(cfg.icon);
    if (img && img.isValid) {
      var box = 96;
      var bx = cx - box / 2, by = H * 0.63;
      var card = $.NSBezierPath.bezierPathWithRoundedRectXRadiusYRadius($.NSMakeRect(bx, by, box, box), 22, 22);
      rgba([21, 28, 44], 0.95).setFill;
      card.fill;
      rgba(cfg.accent, 0.35).setStroke;
      card.lineWidth = 1.8;
      card.stroke;
      var pad = 16;
      img.drawInRectFromRectOperationFraction(
        $.NSMakeRect(bx + pad, by + pad, box - pad * 2, box - pad * 2),
        $.NSZeroRect,
        $.NSCompositingOperationSourceOver,
        1.0
      );
      titleY = H * 0.50;
    }
  }

  var titleColor = $.NSColor.colorWithCalibratedRedGreenBlueAlpha(0.96, 0.97, 0.99, 1.0);
  var subColor = $.NSColor.colorWithCalibratedRedGreenBlueAlpha(0.64, 0.70, 0.80, 1.0);
  var pillText = $.NSColor.colorWithCalibratedRedGreenBlueAlpha(0.88, 0.92, 0.98, 1.0);
  var creditColor = $.NSColor.colorWithCalibratedRedGreenBlueAlpha(0.50, 0.56, 0.66, 1.0);

  drawCentered(cfg.title, titleY, makeAttrs(72, 'bold', titleColor));
  drawCentered(cfg.subtitle, titleY - 58, makeAttrs(29, 'regular', subColor));

  // Optional feature badges
  if (cfg.badges && cfg.badges.length) {
    var pillAttrs = makeAttrs(20, 'medium', pillText);
    var widths = [];
    var totalW = 0;
    var gap = 16;
    for (var i = 0; i < cfg.badges.length; i++) {
      var sz = $.NSString.stringWithString(cfg.badges[i]).sizeWithAttributes(pillAttrs);
      var pw = Math.ceil(sz.width) + 46;
      widths.push(pw);
      totalW += pw + (i > 0 ? gap : 0);
    }
    var px = cx - totalW / 2;
    var py = titleY - 142;
    var ph = 46;
    for (var j = 0; j < cfg.badges.length; j++) {
      var pill = $.NSBezierPath.bezierPathWithRoundedRectXRadiusYRadius($.NSMakeRect(px, py, widths[j], ph), ph / 2, ph / 2);
      rgba([23, 29, 43], 0.92).setFill;
      pill.fill;
      rgba(cfg.accent, 0.35).setStroke;
      pill.lineWidth = 1.4;
      pill.stroke;
      var nsB = $.NSString.stringWithString(cfg.badges[j]);
      var bSz = nsB.sizeWithAttributes(pillAttrs);
      nsB.drawAtPointWithAttributes($.NSMakePoint(px + (widths[j] - bSz.width) / 2, py + (ph - bSz.height) / 2 + 1), pillAttrs);
      px += widths[j] + gap;
    }
  }

  // Optional footer credit
  if (cfg.credit) {
    drawCentered(cfg.credit, 96, makeAttrs(21, 'regular', creditColor));
  }

  var png = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
  png.writeToFileAtomically(outPath, true);
}
`;
  execFileSync('osascript', ['-l', 'JavaScript', '-e', jxa, cfgPath, outPng], { stdio: 'pipe' });
  rmSync(cfgPath, { force: true });
  return outPng;
}

// Build a validated zoompan filter expression for beats that declare `zoom: { scale, anchorX, anchorY, ramp }`.
function buildZoomFilter(beats, trimStart, W, H, fps = 30) {
  const segs = [];
  for (const b of beats) {
    if (!b.zoom || typeof b.zoom !== 'object') continue;
    const scale = clamp(Number(b.zoom.scale ?? 1.3), 1.01, 3.0);
    const s = Math.max(0, b.start - trimStart);
    const e = Math.max(s + 0.4, b.start + b.duration - trimStart);
    const ramp = clamp(Number(b.zoom.ramp ?? 0.55), 0.1, Math.min(2.0, (e - s) / 2.2));
    const ax = clamp(Number(b.zoom.anchorX ?? 0.5), 0, 1);
    const ay = clamp(Number(b.zoom.anchorY ?? 0.5), 0, 1);
    if (![scale, s, e, ramp, ax, ay].every(Number.isFinite)) continue;
    segs.push({ scale, s, e, ramp, ax, ay });
  }
  if (!segs.length) return null;

  let zExpr = '1';
  let axExpr = '0.5';
  let ayExpr = '0.5';
  for (let i = segs.length - 1; i >= 0; i--) {
    const { scale, s, e, ramp, ax, ay } = segs[i];
    const delta = (scale - 1).toFixed(4);
    const s1 = (s + ramp).toFixed(3);
    const e1 = (e - ramp).toFixed(3);
    const localZ =
      `if(between(it,${s.toFixed(3)},${s1}),1+${delta}*(it-${s.toFixed(3)})/${ramp.toFixed(3)},` +
      `if(between(it,${s1},${e1}),${scale.toFixed(4)},` +
      `if(between(it,${e1},${e.toFixed(3)}),1+${delta}*(${e.toFixed(3)}-it)/${ramp.toFixed(3)},${zExpr})))`;
    zExpr = localZ;
    axExpr = `if(between(it,${s.toFixed(3)},${e.toFixed(3)}),${ax.toFixed(4)},${axExpr})`;
    ayExpr = `if(between(it,${s.toFixed(3)},${e.toFixed(3)}),${ay.toFixed(4)},${ayExpr})`;
  }
  return `zoompan=z='${zExpr}':x='(iw-iw/zoom)*(${axExpr})':y='(ih-ih/zoom)*(${ayExpr})':d=1:s=${W}x${H}:fps=${fps}`;
}

export function assemble(outDir, { output = { width: 1920, height: 1080, background: '0x111214' }, endCard = null, _extDir = null, _specDir = null } = {}) {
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
  const mainTotal = end - start;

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

  let endCardIdx = null;
  let ecDur = 0;
  let ecFade = 0;
  if (endCard && typeof endCard === 'object') {
    ecDur = clamp(Number(endCard.duration ?? 2.5), 0.5, 15);
    ecFade = clamp(Number(endCard.fade ?? 0.4), 0, Math.min(1.5, ecDur * 0.5));
    renderEndCardPng(outDir, endCard, W, H, { extDir: _extDir, specDir: _specDir });
    endCardIdx = 3 + audio.length;
    inputs.push('-loop', '1', '-t', (ecDur + ecFade).toFixed(3), '-i', 'endcard.png');
  }

  const total = mainTotal + ecDur;
  const zoomFilter = buildZoomFilter(tl.beats, start, W, H, 30);

  let fc = `[0:v]setpts=PTS-STARTPTS,sendcmd=f=overlay.cmd[v0];` +
    `[2:v]format=rgba[rip];[1:v]format=rgba[cur];` +
    `[v0][rip]overlay@rip=x=-500:y=-500:eval=frame[v1];` +
    `[v1][cur]overlay@cur=x=${Math.round(first.x - cursor.hotX)}:y=${Math.round(first.y - cursor.hotY)}:eval=frame[v2];` +
    `[v2]pad=${W}:${H}:${padX}:${padY}:color=${bg},fps=30,format=yuv420p`;

  if (zoomFilter) {
    fc += `[vpad];[vpad]${zoomFilter},format=yuv420p`;
  }

  if (endCardIdx !== null) {
    const offset = Math.max(0.2, mainTotal - ecFade);
    fc += `,trim=duration=${mainTotal.toFixed(3)},settb=AVTB,setpts=PTS-STARTPTS[vmain];` +
      `[${endCardIdx}:v]fps=30,scale=${W}:${H},setsar=1,format=yuv420p,settb=AVTB,setpts=PTS-STARTPTS[vend];` +
      `[vmain][vend]xfade=transition=fade:duration=${ecFade.toFixed(3)}:offset=${offset.toFixed(3)},format=yuv420p[vout]`;
  } else {
    fc += `[vout]`;
  }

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
