// Minimal Chrome DevTools Protocol client over --remote-debugging-pipe.
// No dependencies. Supports flattened sessions, events, and per-call timeouts.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DEFAULT_CHROME_PATHS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
];

export function defaultChromeBin() {
  return DEFAULT_CHROME_PATHS.find((p) => existsSync(p)) || null;
}

export async function launchChrome({ bin, extDir, profileDir, headless = false, loadViaFlag = false, args = [] }) {
  const flags = [
    '--remote-debugging-pipe',
    '--enable-unsafe-extension-debugging',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-search-engine-choice-screen',
    '--disable-features=Translate,MediaRouter,Compose,ComposeProactiveNudge,AutofillAi',
    '--hide-crash-restore-bubble',
    ...(extDir && loadViaFlag ? [`--load-extension=${extDir}`, `--disable-extensions-except=${extDir}`] : []),
    ...(headless ? ['--headless=new'] : []),
    ...args,
    'about:blank',
  ];
  const proc = spawn(bin, flags, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  const out = proc.stdio[3];
  const inp = proc.stdio[4];
  let nextId = 0;
  let buf = '';
  const pending = new Map();
  const listeners = new Set();
  inp.on('data', (d) => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\0')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject, timer, method } = pending.get(msg.id);
        clearTimeout(timer);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of listeners) fn(msg);
      }
    }
  });
  const exited = new Promise((r) => proc.on('exit', r));
  const send = (method, params = {}, sessionId, timeoutMs = 15000) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method}: timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, method });
      out.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    });
  const on = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
  const close = async () => {
    try { await send('Browser.close', {}, undefined, 3000); } catch { proc.kill(); }
    await Promise.race([exited, sleep(3000)]);
  };
  return { proc, send, on, close };
}

export async function attach(browser, targetId) {
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params = {}, timeoutMs) => browser.send(method, params, sessionId, timeoutMs);
  const evaluate = async (expression, timeoutMs) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    }
    return r.result?.value;
  };
  const on = (method, fn) => browser.on((m) => { if (m.sessionId === sessionId && m.method === method) fn(m.params); });
  return { targetId, sessionId, send, evaluate, on };
}

export async function listTargets(browser, filter) {
  const r = await browser.send('Target.getTargets', filter ? { filter } : {});
  return r.targetInfos;
}

export async function waitFor(fn, { timeout = 10000, interval = 50, label = 'condition' } = {}) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(interval);
  }
  throw new Error(`waitFor ${label}: timed out after ${timeout} ms${last instanceof Error ? ` (${last.message})` : ''}`);
}
