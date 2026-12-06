// Tiny RGBA PNG rasterizer (no dependencies) for the cursor and click-ripple overlays.
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};

function encodePng(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Render with 4x4 supersampling. shade(x, y) returns [r,g,b,a] (a in 0..1) or null.
function render(w, h, shade) {
  const out = Buffer.alloc(w * h * 4);
  const S = 4;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
      const c = shade(x + (sx + 0.5) / S, y + (sy + 0.5) / S);
      if (c) { r += c[0] * c[3]; g += c[1] * c[3]; b += c[2] * c[3]; a += c[3]; }
    }
    const i = (y * w + x) * 4;
    if (a > 0) { out[i] = r / a; out[i + 1] = g / a; out[i + 2] = b / a; }
    out[i + 3] = Math.round((a / (S * S)) * 255);
  }
  return out;
}

function inPolygon(px, py, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i], [xj, yj] = pts[j];
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// Classic arrow pointer, tip at (2,2). Height ~ size px.
export function writeCursorPng(path, size = 30) {
  const k = size / 24;
  const base = [[0, 0], [0, 17], [4, 13.2], [6.8, 19.6], [9.6, 18.4], [6.9, 12.2], [12.3, 12.2]];
  const outer = base.map(([x, y]) => [2 + x * k, 2 + y * k]);
  // inner = outer shrunk toward centroid for a white fill with a dark outline
  const cx = outer.reduce((s, p) => s + p[0], 0) / outer.length;
  const cy = outer.reduce((s, p) => s + p[1], 0) / outer.length;
  const inner = outer.map(([x, y]) => [cx + (x - cx) * 0.78, cy + (y - cy) * 0.82]);
  const w = Math.ceil(16 * k + 4), h = Math.ceil(22 * k + 4);
  const px = render(w, h, (x, y) => {
    if (inPolygon(x, y, inner)) return [255, 255, 255, 1];
    if (inPolygon(x, y, outer)) return [17, 17, 17, 1];
    // soft shadow
    if (inPolygon(x - 1, y - 1.5, outer)) return [0, 0, 0, 0.25];
    return null;
  });
  writeFileSync(path, encodePng(w, h, px));
  return { w, h, hotX: 2, hotY: 2 };
}

// Ring used to mark a click. Returns its size; the overlay is centered on the click point.
export function writeRipplePng(path, diameter = 46, rgb = [64, 140, 255]) {
  const r = diameter / 2;
  const px = render(diameter, diameter, (x, y) => {
    const d = Math.hypot(x - r, y - r);
    if (d <= r - 1 && d >= r - 5) return [...rgb, 0.95];
    if (d < r - 5) return [...rgb, 0.22];
    return null;
  });
  writeFileSync(path, encodePng(diameter, diameter, px));
  return { w: diameter, h: diameter };
}
