#!/usr/bin/env node
// Record a narrated Chrome-extension demo from a .demo.json shot spec.
//   node scripts/run.mjs <spec.demo.json> [--out <dir>] [--beats 1,2] [--assemble-only]
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, mkdtempSync, renameSync, createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve, join, relative, extname, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { launchChrome, defaultChromeBin, attach, listTargets, waitFor, sleep } from './cdp.mjs';
import { narrate } from './tts.mjs';
import { findScreenDevice, grabFrame, findBlobs, startRecording } from './capture.mjs';
import { assemble } from './assemble.mjs';

const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? (argv[i + 1] ?? true) : undefined; };
const valueFlags = new Set(['--out', '--beats']);
const positional = argv.filter((a, i) => !a.startsWith('--') && !valueFlags.has(argv[i - 1]));
const specPath = positional[0] ? resolve(positional[0]) : '';
if (!specPath || !existsSync(specPath)) {
  console.error('Usage: node scripts/run.mjs <spec.demo.json> [--out <dir>] [--beats 1,2] [--assemble-only]');
  process.exit(2);
}
const spec = JSON.parse(readFileSync(specPath, 'utf8'));
if (!/^[\w.-]+$/.test(spec.name || '')) { console.error('spec.name must use only letters, digits, dot, dash or underscore.'); process.exit(2); }
const specDir = dirname(specPath);
const extDir = resolve(specDir, spec.extension.path);
const outDir = resolve(flag('--out') || join(specDir, 'out', spec.name));
mkdirSync(outDir, { recursive: true });
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

if (flag('--assemble-only')) {
  const r = assemble(outDir, { ...spec, _extDir: extDir, _specDir: specDir });
  log(`wrote ${r.outFile} (${r.total.toFixed(2)} s)`);
  process.exit(0);
}

const onlyBeats = flag('--beats') ? String(flag('--beats')).split(',').map(Number) : null;
const beats = spec.beats.filter((_, i) => !onlyBeats || onlyBeats.includes(i + 1));
const pad = spec.padSeconds ?? 0.6;

// 1. Narration first: its length sets each beat's minimum duration.
for (const b of beats) {
  if (!b.text) continue;
  const a = await narrate(spec.narration, b.text, join(outDir, 'audio'));
  b._audio = a.path; b._audioDuration = a.duration;
  log(`narration "${b.id}": ${a.duration.toFixed(2)} s`);
}

// 2. Fresh profile with the extension pinned to the toolbar.
let extId = [...createHash('sha256').update(extDir).digest('hex').slice(0, 32)]
  .map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
const chromeBin = process.env.CHROME_BIN || spec.chrome?.bin || defaultChromeBin();
if (!chromeBin || !existsSync(chromeBin)) throw new Error('Install Google Chrome or set CHROME_BIN to a Chrome binary.');
// A unique throwaway profile per take; only this directory is ever deleted.
const profileDir = mkdtempSync(join(tmpdir(), 'demo-video-profile-'));
mkdirSync(join(profileDir, 'Default'), { recursive: true });
writeFileSync(join(profileDir, 'Default', 'Preferences'), JSON.stringify({
  extensions: { pinned_extensions: [extId] },
  bookmark_bar: { show_on_all_tabs: false },
  browser: { has_seen_welcome_page: true },
  signin: { allowed: false },
}));
const win = { width: 1920, height: 1050, left: 0, top: 0, display: 0, ...spec.window };

// Optional ephemeral localhost static server for tabs that use {extensionOrigin} (avoids file:/// paths in URL bar).
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json',
};
let extServer = null;
let extOrigin = null;
if ((spec.setup?.tabs || []).some((t) => typeof t.url === 'string' && t.url.includes('{extensionOrigin}'))) {
  extServer = createServer((req, res) => {
    const reqPath = decodeURIComponent((req.url || '/').split('?')[0]).replace(/^\/+/, '');
    const filePath = resolve(extDir, reqPath);
    if (!filePath.startsWith(extDir + sep) || !existsSync(filePath) || !statSync(filePath).isFile()) {
      res.writeHead(404); res.end('Not found'); return;
    }
    res.writeHead(200, { 'Content-Type': MIME[extname(filePath).toLowerCase()] || 'application/octet-stream' });
    createReadStream(filePath).pipe(res);
  });
  await new Promise((r, rej) => { extServer.listen(0, '127.0.0.1', r); extServer.once('error', rej); });
  extOrigin = `http://127.0.0.1:${extServer.address().port}`;
  log(`static server ${extOrigin} -> ${extDir}`);
}

console.log('\nKeep your mouse pointer on another display and do not touch the keyboard until the take ends.\n');
const browser = await launchChrome({
  bin: chromeBin, extDir, profileDir,
  args: [`--window-position=${win.left},${win.top}`, `--window-size=${win.width},${win.height}`, ...(spec.chrome?.args || [])],
});

const surfaces = {};
const tl = { name: spec.name, beats: [], cursor: [], clicks: [], frame: null, end: 0, error: null };
let rec = null;
let t0 = 0;
const now = () => (Date.now() - t0) / 1000;
let cursorPos = null;
let panelOpen = false;
let origins = {};

const findExpr = (sel, text) =>
  `[...document.querySelectorAll(${JSON.stringify(sel)})].find(e => ${text ? `(e.innerText||e.textContent||'').includes(${JSON.stringify(text)})` : 'true'}) || null`;

// Centre of a visible element, in the surface's CSS pixels. Waits until it has a size.
async function elementCenter(surface, sel, text, timeout = 3000) {
  const s = surfaces[surface];
  if (!s) throw new Error(`Surface "${surface}" is not open.`);
  const expr = `(() => { const el = ${findExpr(sel, text)}; if (!el) return null;
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const b = el.getBoundingClientRect(); if (b.width < 1 || b.height < 1) return null;
    return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`;
  try { return await waitFor(() => s.evaluate(expr), { timeout, label: 'element' }); }
  catch { throw new Error(`No visible element ${sel}${text ? ` containing "${text}"` : ''} in ${surface}.`); }
}

// Screen origin (window coordinates) of a surface's viewport. All tabs share the page area: its bottom edge is
// fixed, so a tab with a different viewport height (another infobar, say) is shifted by the difference.
const tabSurfaces = new Set();
async function originOf(surface) {
  if (!tabSurfaces.has(surface)) {
    const o = origins[surface];
    if (!o) throw new Error(`No calibrated origin for surface "${surface}".`);
    return o;
  }
  const base = origins[panelOpen ? 'siteOpen' : 'siteClosed'];
  if (!base) throw new Error('Page area not calibrated.');
  const ih = await surfaces[surface].evaluate('innerHeight');
  return { x: base.x, y: base.y + base.ih - ih };
}

async function moveCursor(to, ms = 700) {
  const from = cursorPos || to;
  const steps = Math.max(1, Math.round(ms / 33));
  const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  for (let i = 1; i <= steps; i++) {
    const e = ease(i / steps);
    cursorPos = { x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e };
    tl.cursor.push({ t: now(), ...cursorPos });
    await sleep(33);
  }
}

async function clickSurface(surface, p) {
  const s = surfaces[surface];
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await s.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
    if (type === 'mousePressed') await sleep(70);
  }
}

async function checkSelector(a) {
  const s = surfaces[a.surface];
  if (!s) return false;
  return s.evaluate(`(() => { const el = ${findExpr(a.selector, a.text)}; return !!el; })()`);
}

// Extensions.triggerAction needs the tab-type target, not the page target we attach to.
async function siteTabId() {
  const href = await surfaces.site.evaluate('location.href');
  const tabs = await listTargets(browser, [{ type: 'tab' }]);
  const t = tabs.find((x) => x.url === href) || tabs.find((x) => x.url.startsWith(new URL(href).origin));
  if (!t) throw new Error('No tab target for the site surface.');
  return t.targetId;
}

async function attachPanel() {
  const t = await waitFor(async () => (await listTargets(browser)).find((x) => x.url.startsWith(`chrome-extension://${extId}/`) && x.url.includes(spec.extension.sidePanelPath || 'sidepanel')),
    { timeout: 6000, label: 'side panel target' });
  surfaces.panel = await attach(browser, t.targetId);
  await waitFor(() => surfaces.panel.evaluate('document.readyState === "complete"'), { label: 'side panel load' });
  panelOpen = true;
}

const actions = {
  async hold(sec) { await sleep(sec * 1000); },
  async move(a) {
    const o = await originOf(a.surface);
    let p;
    if (a.selector) p = await elementCenter(a.surface, a.selector, a.text);
    else {
      const vp = await surfaces[a.surface].evaluate('({ w: innerWidth, h: innerHeight })');
      p = { x: a.x * vp.w, y: a.y * vp.h };
    }
    await moveCursor({ x: o.x + p.x, y: o.y + p.y }, a.ms);
  },
  async toolbarClick(a = {}) {
    const icon = panelOpen ? origins.iconOpen : origins.iconClosed;
    await moveCursor(icon, a.moveMs ?? 800);
    await sleep(120);
    tl.clicks.push({ t: now(), ...icon });
    await browser.send('Extensions.triggerAction', { id: extId, targetId: await siteTabId() });
    await attachPanel();
  },
  async closePanel() {
    if (!panelOpen) return;
    await surfaces.extension.evaluate(`(async () => {
      const tabs = await chrome.tabs.query({});
      for (const w of new Set(tabs.map((t) => t.windowId))) await chrome.sidePanel.close({ windowId: w }).catch(() => {});
      return true;
    })()`);
    await waitFor(
      async () => !(await listTargets(browser)).some((x) => x.url.includes(spec.extension.sidePanelPath || 'sidepanel')),
      { timeout: 4000, label: 'side panel closed' }
    );
    delete surfaces.panel;
    panelOpen = false;
    await sleep(250);
  },
  async click(a) {
    const p = await elementCenter(a.surface, a.selector, a.text);
    const o = await originOf(a.surface);
    const scr = { x: o.x + p.x, y: o.y + p.y };
    await moveCursor(scr, a.moveMs ?? 650);
    await sleep(100);
    tl.clicks.push({ t: now(), ...scr });
    await clickSurface(a.surface, p);
  },
  // Press, move along a smooth path through `path` points (fractions of the element's box), release.
  async drag(a) {
    const s = surfaces[a.surface];
    const box = await waitFor(() => s.evaluate(`(() => { const el = ${findExpr(a.selector)}; if (!el) return null;
      const b = el.getBoundingClientRect(); return b.width > 1 ? { x: b.left, y: b.top, w: b.width, h: b.height } : null; })()`),
    { timeout: 3000, label: `drag target ${a.selector}` });
    const o = await originOf(a.surface);
    const pts = a.path.map(([fx, fy]) => ({ x: box.x + fx * box.w, y: box.y + fy * box.h }));
    // Catmull-Rom through the control points.
    const at = (t) => {
      const n = pts.length - 1, seg = Math.min(n - 1, Math.floor(t * n)), u = t * n - seg;
      const p0 = pts[Math.max(0, seg - 1)], p1 = pts[seg], p2 = pts[seg + 1], p3 = pts[Math.min(n, seg + 2)];
      const f = (k) => 0.5 * ((2 * p1[k]) + (-p0[k] + p2[k]) * u + (2 * p0[k] - 5 * p1[k] + 4 * p2[k] - p3[k]) * u * u + (-p0[k] + 3 * p1[k] - 3 * p2[k] + p3[k]) * u * u * u);
      return { x: f('x'), y: f('y') };
    };
    await moveCursor({ x: o.x + pts[0].x, y: o.y + pts[0].y }, a.moveMs ?? 700);
    await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pts[0].x, y: pts[0].y, button: 'none', buttons: 0 });
    await s.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pts[0].x, y: pts[0].y, button: 'left', buttons: 1, clickCount: 1 });
    const steps = Math.max(2, Math.round((a.ms ?? 1500) / 16));
    for (let i = 1; i <= steps; i++) {
      const p = at(i / steps);
      await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'left', buttons: 1 });
      cursorPos = { x: o.x + p.x, y: o.y + p.y };
      tl.cursor.push({ t: now(), ...cursorPos });
      await sleep(16);
    }
    const end = pts[pts.length - 1];
    await s.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: end.x, y: end.y, button: 'left', buttons: 0, clickCount: 1 });
  },
  // A keyboard shortcut, e.g. { surface, key: "z", modifiers: ["meta", "shift"] }. `commands: ["paste"]`
  // makes Chrome run the native editing command (a real paste from the system clipboard).
  async key(a) {
    const bits = { alt: 1, ctrl: 2, meta: 4, shift: 8 };
    const modifiers = (a.modifiers || []).reduce((m, k) => m | (bits[k] || 0), 0);
    const ch = a.key.length === 1 ? a.key : '';
    const code = a.code || (ch ? `Key${ch.toUpperCase()}` : a.key);
    const vk = a.keyCode || (ch ? ch.toUpperCase().charCodeAt(0) : 0);
    const s = surfaces[a.surface];
    await s.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: a.key, code, modifiers, windowsVirtualKeyCode: vk, ...(a.commands ? { commands: a.commands } : {}) });
    await sleep(60);
    await s.send('Input.dispatchKeyEvent', { type: 'keyUp', key: a.key, code, modifiers, windowsVirtualKeyCode: vk });
  },
  // Opt-in: let the extension use the clipboard without a prompt, right before a copy step.
  // This is the real macOS clipboard, so only specs that copy should use it.
  async grantClipboard() {
    await browser.send('Browser.grantPermissions', { origin: `chrome-extension://${extId}`, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
  },
  // Show another tab (instant switch; the tab strip itself is not animated).
  async activate(a) {
    await surfaces[a.surface].send('Page.bringToFront');
    await sleep(250);
  },
  // Attach a tab the extension opened, e.g. { as: "studio", urlIncludes: "studio/studio.html" }.
  // Attach a tab the extension opened: { as, extensionPath: "studio/studio.html" } matches this extension's page
  // exactly; { as, urlIncludes } is a looser fallback. Tabs already attached are skipped; two matches fail the take.
  async waitForTab(a) {
    const attached = new Set(Object.values(surfaces).map((s) => s.targetId));
    const want = a.extensionPath ? `chrome-extension://${extId}/${a.extensionPath.replace(/^\//, '')}` : null;
    const matches = (u) => (want ? u.split(/[?#]/)[0] === want : u.includes(a.urlIncludes));
    const found = await waitFor(async () => {
      const c = (await listTargets(browser)).filter((x) => x.type === 'page' && !attached.has(x.targetId) && matches(x.url));
      return c.length ? c : null;
    }, { timeout: a.timeout ?? 8000, label: `tab ${a.extensionPath || a.urlIncludes}` });
    if (found.length > 1) throw new Error(`waitForTab: ${found.length} tabs match ${a.extensionPath || a.urlIncludes}; expected one.`);
    const s = await attach(browser, found[0].targetId);
    await waitFor(() => s.evaluate('document.readyState === "complete"'), { timeout: a.timeout ?? 8000, label: `${a.as} load` });
    surfaces[a.as] = s; tabSurfaces.add(a.as);
  },
  async waitFor(a) {
    await waitFor(() => checkSelector(a), { timeout: a.timeout ?? 8000, label: `${a.surface} ${a.selector}${a.text ? ` "${a.text}"` : ''}` });
  },
  // Like waitFor, but with a short grace period for async UI updates; fails the take.
  async expect(a) {
    try { await waitFor(() => checkSelector(a), { timeout: a.timeout ?? 2000, label: 'expect' }); }
    catch { throw new Error(`expect failed: ${a.surface} ${a.selector}${a.text ? ` containing "${a.text}"` : ''}`); }
  },
  // Polls up to waitMs for any of the texts (e.g. a late cookie banner) and clicks the first match.
  async clickIfPresent(a) {
    const until = Date.now() + (a.waitMs ?? 0);
    do {
      for (const text of a.texts) {
        const hit = await surfaces[a.surface].evaluate(`(() => { const el = ${findExpr(a.selector || 'button, a, [role=button]', text)}; if (el) { el.click(); return true; } return false; })()`);
        if (hit) { log(`clicked "${text}"`); await sleep(600); return; }
      }
      await sleep(250);
    } while (Date.now() < until);
  },
  // Escape hatch: runs author-written JS from the spec inside the demo page (via CDP), never on the host.
  // Only run specs you trust, as you would any script.
  async eval(a) { await surfaces[a.surface].evaluate(a.js); },
};

let recError = null;
async function runAction(action) {
  if (recError) throw recError;
  const [name, arg] = Object.entries(action)[0];
  const fn = actions[name];
  if (!fn) throw new Error(`Unknown action "${name}".`);
  await fn(arg);
}

// Show a magenta badge on the extension's toolbar button so calibration can find it on screen.
async function badgeMarker(on) {
  await surfaces.extension.evaluate(on
    ? `Promise.all([chrome.action.setBadgeBackgroundColor({ color: '#FF00FF' }), chrome.action.setBadgeTextColor?.({ color: '#FF00FF' }), chrome.action.setBadgeText({ text: '88' })]).then(() => true)`
    : `chrome.action.setBadgeText({ text: '' }).then(() => true)`);
}

// The toolbar button is centred above-left of its badge.
function iconFromBadge(b) {
  if (!b) return null;
  const off = spec.toolbarIcon?.badgeOffset || { x: -4, y: -5 };
  return { x: Math.round((b.minX + b.maxX) / 2 + off.x), y: Math.round((b.minY + b.maxY) / 2 + off.y) };
}

// Locate the toolbar button from its magenta badge, waiting until the toolbar stops changing
// (Chrome animates pills such as "Sign in" that shift the extension icons).
async function locateIcon(device, region, scale, contentTop) {
  let prev = null;
  await ensureFrontmost();
  for (let i = 0; i < 20; i++) {
    await ensureFrontmost();
    const base = grabFrame({ device, region, scale });
    await badgeMarker(true); await sleep(250);
    const f = grabFrame({ device, region, scale });
    await badgeMarker(false);
    const b = findBlobs(f, { baseline: base }).filter((x) => x.minX > region.width / 2 && x.maxY < contentTop).sort((a, c) => a.minY - c.minY)[0];
    if (b && prev && Math.abs(b.cx - prev.cx) < 1 && Math.abs(b.cy - prev.cy) < 1) return iconFromBadge(b);
    prev = b;
    await sleep(750);
  }
  throw new Error('Calibration failed: toolbar button not found or never settled. Is the Chrome window frontmost and the extension pinned?');
}

// Bring this Chrome process to the front by PID and confirm it. (Activating by app name is wrong:
// AppleScript resolves "Google Chrome for Testing" to the user's regular Google Chrome.)
// macOS may refuse activation from a background process, so retry and verify.
async function ensureFrontmost() {
  const pid = browser.proc.pid;
  const frontPid = () => {
    try { return Number(String(execFileSync('osascript', ['-e', 'tell application "System Events" to get unix id of first process whose frontmost is true'])).trim()); }
    catch { return -1; }
  };
  for (let i = 0; i < 4; i++) {
    if (frontPid() === pid) return;
    try {
      execFileSync('osascript', ['-l', 'JavaScript', '-e',
        `ObjC.import('AppKit'); const a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid}); if (a) a.activateWithOptions(2);`]);
    } catch {}
    await sleep(600);
  }
  if (frontPid() !== pid) throw new Error('The Chrome for Testing window is not in front (another app took focus). Click its window once, keep hands off, and rerun.');
}

async function injectMarker(surface, on) {
  await surfaces[surface].evaluate(on
    ? `(() => { const d = document.createElement('div'); d.id = '__demo_marker'; d.style.cssText = 'position:fixed;left:0;top:0;width:8px;height:8px;background:#FF00FF;z-index:2147483647;pointer-events:none'; document.documentElement.appendChild(d); })()`
    : `document.getElementById('__demo_marker')?.remove()`);
}

try {
  // Load unpacked via CDP (works on branded Google Chrome with zero "Chrome for Testing" infobar).
  const loaded = await browser.send('Extensions.loadUnpacked', { path: extDir });
  if (loaded?.id) extId = loaded.id;
  const sw = await waitFor(async () => (await listTargets(browser)).find((t) => t.url.startsWith(`chrome-extension://${extId}/`) && t.type === 'service_worker'), { label: 'extension service worker' });
  surfaces.extension = await attach(browser, sw.targetId);

  // 3. Setup tabs. The first tab reuses Chrome's initial about:blank page.
  const first = (await listTargets(browser)).find((t) => t.type === 'page');
  for (const [i, tab] of spec.setup.tabs.entries()) {
    const targetId = i === 0 ? first.targetId : (await browser.send('Target.createTarget', { url: 'about:blank' })).targetId;
    const s = await attach(browser, targetId);
    await s.send('Page.enable');
    // {extensionOrigin} serves files from extDir over 127.0.0.1; {extensionDir} opens them via file://.
    let resolvedUrl = tab.url;
    if (extOrigin) resolvedUrl = resolvedUrl.replaceAll('{extensionOrigin}', extOrigin);
    resolvedUrl = resolvedUrl.replace('file://{extensionDir}', pathToFileURL(extDir).href).replace('{extensionDir}', pathToFileURL(extDir).pathname);
    await s.send('Page.navigate', { url: resolvedUrl });
    await waitFor(() => s.evaluate('document.readyState === "complete"'), { timeout: 30000, label: `${tab.as} load` });
    surfaces[tab.as] = s; tabSurfaces.add(tab.as);
  }
  await surfaces.site.send('Page.bringToFront');
  for (const a of spec.setup.actions || []) await runAction(a);
  await sleep(1000);
  await ensureFrontmost();

  // 4. Calibrate where each surface's viewport sits inside the captured window.
  const { bounds } = await browser.send('Browser.getWindowForTarget', { targetId: surfaces.site.targetId });
  const dpr = await surfaces.site.evaluate('devicePixelRatio');
  const region = { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height };
  const device = findScreenDevice(win.display);
  tl.frame = { width: region.width, height: region.height };

  // Markers are found by comparing a frame with them shown against one without, so page artwork
  // that happens to be magenta is ignored.
  const base0 = grabFrame({ device, region, scale: dpr });
  await injectMarker('site', true); await sleep(300);
  const f0 = grabFrame({ device, region, scale: dpr });
  await injectMarker('site', false);
  const m = findBlobs(f0, { baseline: base0 }).find((b) => b.minX < 200);
  if (!m) throw new Error('Calibration failed: site marker not visible. Is the Chrome window frontmost on display ' + win.display + '?');
  origins.siteClosed = { x: m.minX, y: m.minY, ih: await surfaces.site.evaluate('innerHeight') };

  await browser.send('Extensions.triggerAction', { id: extId, targetId: await siteTabId() });
  await attachPanel(); await sleep(800);
  origins.iconOpen = await locateIcon(device, region, dpr, 120);
  const panelW = await surfaces.panel.evaluate('innerWidth');
  const base1 = grabFrame({ device, region, scale: dpr });
  await injectMarker('site', true); await injectMarker('panel', true); await sleep(300);
  const f1 = grabFrame({ device, region, scale: dpr });
  await injectMarker('site', false); await injectMarker('panel', false);
  const blobs = findBlobs(f1, { baseline: base1 });
  const ms = blobs.find((b) => b.minX < 200);
  const mp = blobs.find((b) => b.minX >= region.width - panelW - 30);
  if (!ms || !mp) throw new Error('Calibration failed: markers not visible with the side panel open.');
  origins.siteOpen = { x: ms.minX, y: ms.minY, ih: await surfaces.site.evaluate('innerHeight') };
  origins.panel = { x: mp.minX, y: mp.minY };
  log('origins', JSON.stringify(origins));

  // Reset: close the panel, clear extension state, reload the site so the take starts fresh.
  // chrome.tabs.query returns windowId without the "tabs" permission.
  await surfaces.extension.evaluate(`(async () => {
    const tabs = await chrome.tabs.query({});
    for (const w of new Set(tabs.map((t) => t.windowId))) await chrome.sidePanel.close({ windowId: w }).catch(() => {});
    await chrome.storage.local.clear(); await chrome.storage.session.clear(); return true; })()`);
  await waitFor(async () => !(await listTargets(browser)).some((x) => x.url.includes(spec.extension.sidePanelPath || 'sidepanel')), { timeout: 4000, label: 'side panel closed' });
  delete surfaces.panel; panelOpen = false;
  await surfaces.site.send('Page.reload');
  await sleep(500);
  await waitFor(() => surfaces.site.evaluate('document.readyState === "complete"'), { timeout: 30000, label: 'site reload' });
  for (const a of spec.setup.actions || []) await runAction(a);
  await sleep(1000);
  origins.iconClosed = await locateIcon(device, region, dpr, origins.siteClosed.y);
  log('toolbar button (panel closed)', JSON.stringify(origins.iconClosed));

  // 5. Record. Remove the previous take's timeline first so --assemble-only can never pair it with new footage.
  rmSync(join(outDir, 'timeline.json'), { force: true });
  await ensureFrontmost();
  rec = startRecording({ device, region, scale: dpr, outPath: join(outDir, 'capture.part.mp4'), outW: region.width, outH: region.height });
  rec.failed.then((e) => { if (e) recError = e; });
  t0 = await rec.started;
  const start = spec.cursor?.start || { x: 0.5, y: 0.5 };
  const vp = await surfaces.site.evaluate('({ w: innerWidth, h: innerHeight })');
  cursorPos = { x: origins.siteClosed.x + start.x * vp.w, y: origins.siteClosed.y + start.y * vp.h };
  tl.cursor.push({ t: 0, ...cursorPos });
  await sleep((spec.preRollSeconds ?? 1) * 1000);

  for (const b of beats) {
    const bStart = now();
    const minDur = Math.max(b.target ?? 0, (b._audioDuration ?? 0) + pad);
    log(`beat "${b.id}" at ${bStart.toFixed(2)} s (min ${minDur.toFixed(2)} s)`);
    for (const a of b.actions || []) await runAction(a);
    const elapsed = now() - bStart;
    if (elapsed < minDur) await sleep((minDur - elapsed) * 1000);
    if (recError) throw recError;
    const dur = now() - bStart;
    tl.beats.push({
      id: b.id, text: b.text, start: bStart, duration: dur,
      audio: b._audio && relative(outDir, b._audio), audioDuration: b._audioDuration,
      ...(b.zoom ? { zoom: b.zoom } : {}),
      overrun: elapsed > minDur ? +(elapsed - minDur).toFixed(2) : 0,
    });
    tl.cursor.push({ t: now(), ...cursorPos });
  }
  await sleep((spec.postRollSeconds ?? 0.5) * 1000);
  if (recError) throw recError;
  tl.end = now();
} catch (e) {
  tl.error = e.message;
  log('TAKE FAILED:', e.message);
} finally {
  try {
    if (rec) await rec.stop();
  } catch (e) {
    tl.error = tl.error || e.message;
    log('TAKE FAILED:', e.message);
  } finally {
    await browser.close();
    if (extServer) await new Promise((r) => extServer.close(r));
    rmSync(profileDir, { recursive: true, force: true });
  }
}

// Publish the capture and its timeline together, only for a complete take.
if (tl.error) {
  writeFileSync(join(outDir, 'timeline.failed.json'), JSON.stringify(tl, null, 2));
  process.exit(1);
}
renameSync(join(outDir, 'capture.part.mp4'), join(outDir, 'capture.mp4'));
writeFileSync(join(outDir, 'timeline.json'), JSON.stringify(tl, null, 2));
const r = assemble(outDir, { ...spec, _extDir: extDir, _specDir: specDir });
for (const b of tl.beats) log(`beat "${b.id}": start ${b.start.toFixed(2)} s, ${b.duration.toFixed(2)} s, narration ${b.audioDuration?.toFixed(2) ?? '-'} s${b.overrun ? `, actions overran by ${b.overrun} s` : ''}`);
log(`wrote ${r.outFile} (${r.total.toFixed(2)} s)`);
