// End-to-end check for the video recording mode.
//
//   node test/e2e.mjs [scratch-dir]        (CHROME=/path/to/chrome to override)
//
// Loads a copy of the extension into a throwaway Chrome profile over the
// DevTools pipe (Extensions.loadUnpacked needs --remote-debugging-pipe and
// --enable-unsafe-extension-debugging; branded Chrome ignores --load-extension),
// records an animated page, pulls the stored files out of IndexedDB and leaves
// them in <scratch>/out for ffprobe. A Chrome window opens for the duration.
//
// Recordings are started with the extension's keyboard shortcut dispatched via
// Input.dispatchKeyEvent on the page: Chrome treats that as the user invoking
// the extension, which is what grants tabCapture access to the tab. Host
// permissions do not substitute for that, so the manifest is used as shipped.
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync, cpSync, rmSync, createWriteStream, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function detectChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const candidates = process.platform === 'win32'
    ? [
        path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
        path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
        path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe')
      ]
    : process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return candidates.find((p) => p && existsSync(p)) || candidates[0];
}

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRATCH = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'screenshot-studio-e2e'));
const CHROME = detectChrome();
const EXT = path.join(SCRATCH, 'ext');
const PROFILE = path.join(SCRATCH, 'profile');
const OUT = path.join(SCRATCH, 'out');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

rmSync(EXT, { recursive: true, force: true });
rmSync(PROFILE, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
cpSync(PROJECT, EXT, { recursive: true, filter: (src) => !/[/\\](\.git|test|node_modules)([/\\]|$)/.test(src) });

const ANIM = `<!doctype html><title>Anim test</title>
<style>body{margin:0;background:#fff;font-family:monospace} #box{position:absolute;top:40px;width:120px;height:120px;background:#2563eb}
#n{font-size:48px;position:absolute;top:200px;left:20px}</style>
<div id="box"></div><div id="n">0</div>
<script>let f=0;function tick(){f++;document.getElementById('box').style.left=(f*7%800)+'px';document.getElementById('n').textContent=f;requestAnimationFrame(tick)}requestAnimationFrame(tick)</script>`;
const server = createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(ANIM); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const pageUrl = `http://127.0.0.1:${server.address().port}/anim.html`;

const chrome = spawn(CHROME, [
  '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
  `--user-data-dir=${PROFILE}`, '--no-first-run', '--no-default-browser-check',
  '--window-size=1200,800', pageUrl
], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
chrome.stderr.pipe(createWriteStream(path.join(OUT, 'chrome-stderr.log')));

const pipeOut = chrome.stdio[3];
const pipeIn = chrome.stdio[4];
let buf = '';
let nextId = 1;
const pending = new Map();
const events = [];
pipeIn.setEncoding('utf8');
pipeIn.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\0')) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      m.error ? reject(new Error(`${m.error.message} ${m.error.data || ''}`)) : resolve(m.result);
    } else events.push(m);
  }
});
function cdp(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    pipeOut.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
  });
}

async function attachPage(url) {
  const { targetId } = await cdp('Target.createTarget', { url });
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  await cdp('Runtime.enable', {}, sessionId);
  const ev = async (expression) => {
    const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  for (let i = 0; i < 50 && (await ev('document.readyState')) !== 'complete'; i++) await sleep(100);
  return { targetId, sessionId, ev };
}

// Press Alt+Shift+R on the given page: the extension's "record-viewport"
// command. A command invocation is what grants tabCapture access to the tab.
async function pressShortcut(pageSessionId, key = 'R') {
  const isMac = process.platform === 'darwin';
  const keys = {
    R: { code: 'KeyR', windowsVirtualKeyCode: 82, nativeVirtualKeyCode: isMac ? 15 : 82 },
    V: { code: 'KeyV', windowsVirtualKeyCode: 86, nativeVirtualKeyCode: isMac ? 9 : 86 }
  };
  const base = { modifiers: 9, key, ...keys[key] };
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...base }, pageSessionId);
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, pageSessionId);
}

async function attachExisting(urlPrefix) {
  let t = null;
  for (let i = 0; i < 50 && !t; i++) {
    const { targetInfos } = await cdp('Target.getTargets');
    t = targetInfos.find((x) => x.type === 'page' && x.url.startsWith(urlPrefix));
    if (!t) await sleep(100);
  }
  if (!t) throw new Error(`Timed out waiting for target matching ${urlPrefix}`);
  const { sessionId } = await cdp('Target.attachToTarget', { targetId: t.targetId, flatten: true });
  await cdp('Runtime.enable', {}, sessionId);
  return { targetId: t.targetId, sessionId };
}

async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(150); }
  return false;
}

const log = (...a) => console.log(...a);
let failures = 0;
log('scratch dir', SCRATCH);
const check = (cond, label, extra = '') => { log(`${cond ? 'PASS' : 'FAIL'} ${label}${extra ? ' — ' + extra : ''}`); if (!cond) failures++; };

try {
  const { id: extId } = await cdp('Extensions.loadUnpacked', { path: EXT });
  log('extension id', extId);

  // Collect worker console output / exceptions.
  let sw = null;
  for (let i = 0; i < 50 && !sw; i++) {
    const { targetInfos } = await cdp('Target.getTargets');
    sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.includes(extId));
    if (!sw) await sleep(100);
  }
  check(!!sw, 'service worker started');
  const swSession = (await cdp('Target.attachToTarget', { targetId: sw.targetId, flatten: true })).sessionId;
  await cdp('Runtime.enable', {}, swSession);

  const page = await attachPage(`chrome-extension://${extId}/viewer/viewer.html`);
  const { ev } = page;
  const activeTabId = () => ev(`(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0].id)()`);

  /* ---- scenario 1: start via the keyboard shortcut, run for ~4 s, stop via the toggle ---- */
  const anim = await attachExisting(pageUrl);
  await cdp('Target.activateTarget', { targetId: anim.targetId });
  await sleep(300);
  const tabId = await activeTabId();
  await pressShortcut(anim.sessionId);
  const startedByKey = await waitFor(async () => !!(await ev(`chrome.storage.session.get('recording')`)).recording);
  check(startedByKey, 'shortcut (Alt+Shift+R via CDP) starts a recording');
  await sleep(600);
  // The popup, opened as a tab, must reflect the live recording.
  const popup = await attachPage(`chrome-extension://${extId}/popup/popup.html`);
  await sleep(500);
  const popupState = await popup.ev(`({ label: document.querySelector('#record .label').textContent, kbd: document.querySelector('#record .kbd').textContent, cls: document.querySelector('#record').className, fps: document.querySelector('#fps').value, fmt: document.querySelector('#videoFormat').value })`);
  check(popupState.label === 'Stop recording' && /^\d+:\d\d$/.test(popupState.kbd) && /recording/.test(popupState.cls), 'popup shows Stop + elapsed clock while recording', JSON.stringify(popupState));
  check(popupState.fps === '60' && popupState.fmt === 'mp4', 'popup shows the default video settings');
  await cdp('Target.closeTarget', { targetId: popup.targetId });
  const state = await ev(`chrome.storage.session.get('recording')`);
  check(state.recording && state.recording.tabId === tabId, 'recording state stored in session storage');
  check((await ev(`chrome.action.getBadgeText({})`)) === 'REC', 'badge shows REC while recording');
  check(/Recording… click to stop/.test(await ev(`chrome.action.getTitle({})`)), 'toolbar title explains how to stop', await ev(`chrome.action.getTitle({})`));
  const pageText = (await cdp('Runtime.evaluate', { expression: 'document.documentElement.innerText', returnByValue: true }, anim.sessionId)).result.value;
  check(!/Recording/.test(pageText), 'nothing is injected into the page while recording (it would be captured)');
  const offs = await ev(`chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })`);
  check(offs.length === 1, 'offscreen document is open');
  await sleep(4000);
  const stopped = await ev(`chrome.runtime.sendMessage({ type: 'record' })`);
  check(stopped && stopped.ok && stopped.size > 0, 'second toggle stops and returns a file', JSON.stringify(stopped));
  check((await ev(`chrome.action.getBadgeText({})`)) === '', 'badge cleared after stop');
  check((await ev(`chrome.action.getTitle({})`)) === 'Screenshot Studio', 'toolbar title restored after stop');
  check(!(await ev(`chrome.storage.session.get('recording')`)).recording, 'session state cleared after stop');
  check((await ev(`chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })`)).length === 0, 'offscreen document closed after stop');
  const viewers = (await cdp('Target.getTargets')).targetInfos.filter((t) => t.url.includes(`viewer.html?id=${stopped.id}`));
  check(viewers.length === 1, 'viewer tab opened for the recording');

  const dumpShot = async (id) => {
    const d = await ev(`(async () => {
      const { getShot } = await import('/lib/store.js');
      const s = await getShot(${JSON.stringify(id)});
      const b64 = await new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result.split(',')[1]); r.readAsDataURL(s.blob); });
      const { blob, ...meta } = s;
      return { b64, meta };
    })()`);
    const file = path.join(OUT, d.meta.filename);
    writeFileSync(file, Buffer.from(d.b64, 'base64'));
    log('stored meta', JSON.stringify(d.meta));
    log('wrote', file);
    return d.meta;
  };
  const dump = { meta: await dumpShot(stopped.id) };

  // The viewer tab for the recording: does the <video> element get a finite duration?
  const vSession = (await cdp('Target.attachToTarget', { targetId: viewers[0].targetId, flatten: true })).sessionId;
  await cdp('Runtime.enable', {}, vSession);
  await sleep(1500);
  const vinfo = (await cdp('Runtime.evaluate', { expression: `(() => { const v = document.querySelector('#clip'); const cs = (sel) => getComputedStyle(document.querySelector(sel)).display; return { hidden: v.hidden, duration: v.duration, w: v.videoWidth, h: v.videoHeight, info: document.querySelector('#info').textContent, copyHidden: document.querySelector('#copy').hidden, shotDisplay: cs('#shot'), clipDisplay: cs('#clip'), copyDisplay: cs('#copy'), zoomDisplay: cs('#zoom') }; })()`, returnByValue: true }, vSession)).result.value;
  log('viewer', JSON.stringify(vinfo));
  check(vinfo && !vinfo.hidden && vinfo.w === dump.meta.width && vinfo.h === dump.meta.height, 'viewer plays the video at the recorded size');
  check(vinfo.shotDisplay === 'none' && vinfo.clipDisplay !== 'none' && vinfo.copyDisplay === 'none' && vinfo.zoomDisplay === 'none', 'video viewer really hides the image element and image-only buttons', JSON.stringify(vinfo));
  check(Number.isFinite(vinfo.duration) && vinfo.duration > 3, 'viewer shows a finite duration', String(vinfo.duration));

  /* ---- scenario 2: the recorded tab is closed mid-recording ---- */
  await ev(`chrome.runtime.sendMessage({ type: 'set-settings', settings: { videoFormat: 'webm', fps: 30, scale: 'css' } })`);
  const { targetId: animTarget } = await cdp('Target.createTarget', { url: pageUrl });
  await sleep(800);
  const anim2 = { sessionId: (await cdp('Target.attachToTarget', { targetId: animTarget, flatten: true })).sessionId };
  await cdp('Target.activateTarget', { targetId: animTarget });
  await sleep(300);
  const tabId2 = await activeTabId();
  const cssSize = (await cdp('Runtime.evaluate', { expression: '({ w: innerWidth, h: innerHeight })', returnByValue: true }, anim2.sessionId)).result.value;
  await pressShortcut(anim2.sessionId);
  const started2 = await waitFor(async () => !!(await ev(`chrome.storage.session.get('recording')`)).recording);
  check(started2, 'second recording starts via shortcut');
  await sleep(2500);
  await ev(`chrome.tabs.remove(${tabId2})`);
  await sleep(3000);
  check(!(await ev(`chrome.storage.session.get('recording')`)).recording, 'closing the tab ends the recording and clears state');
  check((await ev(`chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })`)).length === 0, 'offscreen document closed after tab close');
  const viewers2 = (await cdp('Target.getTargets')).targetInfos.filter((t) => t.url.includes('viewer.html?id=') && !t.url.includes(stopped.id));
  check(viewers2.length === 1, 'viewer opened for the recording cut short by the tab closing');
  const shots = await ev(`(async () => { const { listShots } = await import('/lib/store.js'); return (await listShots()).map(({ blob, ...m }) => m); })()`);
  log('stored shots', JSON.stringify(shots.map((s) => ({ mode: s.mode, size: s.size, duration: s.duration, filename: s.filename }))));
  check(shots.filter((s) => s.mode === 'video').length === 2, 'two recordings stored');
  const second = shots.find((s) => s.id !== stopped.id);
  check(second.format === 'webm' && second.fps === 30 && second.width === cssSize.w - (cssSize.w % 2) && second.height === cssSize.h - (cssSize.h % 2), 'second recording honours WebM / 30 fps / 1x settings', JSON.stringify({ format: second.format, fps: second.fps, w: second.width, h: second.height, css: cssSize }));
  await dumpShot(second.id);
  const popup2 = await attachPage(`chrome-extension://${extId}/popup/popup.html`);
  await sleep(500);
  const recent = await popup2.ev(`[...document.querySelectorAll('#recent-list .dim')].map((d) => d.textContent)`);
  check(recent.length === 2 && recent.every((t) => /^▶ \d+:\d\d$/.test(t)), 'popup recent list shows recordings with their length', JSON.stringify(recent));
  check((await popup2.ev(`document.querySelector('#record .label').textContent`)) === 'Record video', 'popup back to Record video when idle');
  await cdp('Target.closeTarget', { targetId: popup2.targetId });

  /* ---- scenario 2b: a plain screenshot must not show the empty video element ---- */
  const { targetId: animTarget3 } = await cdp('Target.createTarget', { url: pageUrl });
  await sleep(800);
  const anim3 = { sessionId: (await cdp('Target.attachToTarget', { targetId: animTarget3, flatten: true })).sessionId };
  await cdp('Target.activateTarget', { targetId: animTarget3 });
  await sleep(300);
  await pressShortcut(anim3.sessionId, 'V');
  const shotViewer = await waitFor(async () => (await cdp('Target.getTargets')).targetInfos.some((t) => t.url.includes('viewer.html?id=') && !t.url.includes(stopped.id) && !t.url.includes(second.id)));
  check(shotViewer, 'Alt+Shift+V screenshot opens a viewer');
  const shotTarget = (await cdp('Target.getTargets')).targetInfos.find((t) => t.url.includes('viewer.html?id=') && !t.url.includes(stopped.id) && !t.url.includes(second.id));
  const sSession = (await cdp('Target.attachToTarget', { targetId: shotTarget.targetId, flatten: true })).sessionId;
  await cdp('Runtime.enable', {}, sSession);
  await sleep(1000);
  const sinfo = (await cdp('Runtime.evaluate', { expression: `(() => { const cs = (sel) => getComputedStyle(document.querySelector(sel)).display; const img = document.querySelector('#shot'); return { imgW: img.naturalWidth, shotDisplay: cs('#shot'), clipDisplay: cs('#clip'), copyDisplay: cs('#copy'), info: document.querySelector('#info').textContent }; })()`, returnByValue: true }, sSession)).result.value;
  log('screenshot viewer', JSON.stringify(sinfo));
  check(sinfo.imgW > 0 && sinfo.shotDisplay !== 'none' && sinfo.clipDisplay === 'none' && sinfo.copyDisplay !== 'none', 'screenshot viewer shows the image and hides the video element', JSON.stringify(sinfo));

  /* ---- scenario 3: start on a chrome:// page is refused cleanly ---- */
  const { targetId: chromeTarget } = await cdp('Target.createTarget', { url: 'chrome://version' });
  await sleep(1000);
  await cdp('Target.activateTarget', { targetId: chromeTarget });
  await sleep(300);
  const tabId3 = await activeTabId();
  const refused = await ev(`chrome.runtime.sendMessage({ type: 'record', tabId: ${tabId3} })`);
  check(refused && !refused.ok && /Chrome blocks|Cannot access a chrome/.test(refused.error), 'chrome:// page refused with an error', JSON.stringify(refused));
  check(!(await ev(`chrome.storage.session.get('recording')`)).recording, 'no state left behind after refusal');
  void chromeTarget; void animTarget;

  await sleep(300);
  const logs = events.filter((e) => e.method === 'Runtime.consoleAPICalled' || e.method === 'Runtime.exceptionThrown');
  log('console/exception events across worker, popup and viewer sessions:', logs.length);
  for (const e of logs) log('  ', e.sessionId === swSession ? 'worker' : 'page', e.method, JSON.stringify(e.params).slice(0, 300));
  check(!logs.some((e) => e.method === 'Runtime.exceptionThrown'), 'no uncaught exceptions in extension pages');
} catch (err) {
  failures++;
  console.error('HARNESS ERROR', err);
} finally {
  chrome.kill();
  server.close();
  log(failures ? `${failures} FAILURE(S)` : 'ALL PASSED');
  process.exit(failures ? 1 : 0);
}
