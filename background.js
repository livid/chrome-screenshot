import { putShot, deleteChunks, pruneOrphanedChunks } from './lib/store.js';
import {
  dataUrlToBuffer,
  dataUrlToBlob,
  readPngSize,
  createStitcher,
  cropBitmap,
  fitScale
} from './lib/imaging.js';
import { filenameFor } from './lib/filename.js';

export const DEFAULTS = {
  format: 'png',       // png | jpeg | webp
  quality: 0.92,       // jpeg/webp only
  scale: 'device',     // device (native dpr) | css (1x)
  hideSticky: true,    // hide fixed/sticky chrome while scrolling a full page
  settle: 250,         // ms to wait after each scroll before capturing
  delay: 0,            // seconds to wait before starting a capture
  after: 'preview',    // preview | download
  videoFormat: 'mp4',  // mp4 (H.264) | webm (VP9)
  fps: 60,             // frame-rate cap for recordings
  audio: false         // record tab audio alongside the video
};

const VALID_FORMATS = new Set(['png', 'jpeg', 'webp']);
const VALID_SCALES = new Set(['device', 'css']);
const VALID_AFTER = new Set(['preview', 'download']);
const VALID_VIDEO_FORMATS = new Set(['mp4', 'webm']);
const VALID_CAPTURE_MODES = new Set(['viewport', 'fullpage', 'area', 'element']);
const VALID_SELECTION_MODES = new Set(['area', 'element']);

const RESTRICTED_PROTOCOLS = new Set([
  'chrome:', 'edge:', 'about:', 'devtools:', 'chrome-extension:',
  'chrome-search:', 'chrome-untrusted:', 'view-source:', 'brave:', 'vivaldi:', 'opera:'
]);

// Roughly 150 screens; anything beyond that is an infinite-scroll page whose
// stitched image would exceed Chrome's canvas limits anyway.
const MAX_TILES = 150;

// Injected via chrome.scripting.insertCSS (which bypasses host style-src CSP)
// so overlay scrollbars aren't caught mid-fade without reflowing classic scrollbars.
const SCROLLBAR_HIDE_CSS = `
  ::-webkit-scrollbar, ::-webkit-scrollbar-thumb, ::-webkit-scrollbar-track,
  ::-webkit-scrollbar-corner { background: transparent !important; }
  ::-webkit-scrollbar-thumb { box-shadow: none !important; border-color: transparent !important; }
  html { scrollbar-color: transparent transparent !important; }
`;

const EXT_ORIGIN = chrome.runtime.getURL('');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sanitizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const clamp = (val, min, max, fallback) =>
    typeof val === 'number' && Number.isFinite(val) ? Math.min(max, Math.max(min, val)) : fallback;
  return {
    format: VALID_FORMATS.has(src.format) ? src.format : DEFAULTS.format,
    quality: clamp(src.quality, 0.1, 1, DEFAULTS.quality),
    scale: VALID_SCALES.has(src.scale) ? src.scale : DEFAULTS.scale,
    hideSticky: typeof src.hideSticky === 'boolean' ? src.hideSticky : DEFAULTS.hideSticky,
    settle: Math.round(clamp(src.settle, 0, 5000, DEFAULTS.settle)),
    delay: clamp(src.delay, 0, 30, DEFAULTS.delay),
    after: VALID_AFTER.has(src.after) ? src.after : DEFAULTS.after,
    videoFormat: VALID_VIDEO_FORMATS.has(src.videoFormat) ? src.videoFormat : DEFAULTS.videoFormat,
    fps: Math.round(clamp(src.fps, 1, 60, DEFAULTS.fps)),
    audio: typeof src.audio === 'boolean' ? src.audio : DEFAULTS.audio
  };
}

function validateRect(rect) {
  if (!rect || typeof rect !== 'object') throw new Error('Invalid capture region.');
  const { x, y, width, height } = rect;
  if (![x, y, width, height].every((n) => typeof n === 'number' && Number.isFinite(n))) {
    throw new Error('Invalid capture region.');
  }
  if (width <= 0 || height <= 0) throw new Error('Selected region is too small to capture.');
  return { x, y, width, height };
}

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return sanitizeSettings(settings);
}

/* ------------------------------------------------------------------ *
 * Functions below run in the page (isolated world) via chrome.scripting
 * They must be fully self-contained.
 * ------------------------------------------------------------------ */

function pageMetrics() {
  const de = document.documentElement;
  const body = document.body;
  const quirks = document.compatMode === 'BackCompat' && body;
  const vw = Math.max(
    1,
    quirks ? body.clientWidth : Math.min(de.clientWidth || window.innerWidth, window.innerWidth)
  );
  const vh = Math.max(
    1,
    quirks ? body.clientHeight : Math.min(de.clientHeight || window.innerHeight, window.innerHeight)
  );
  return {
    width: Math.max(de.scrollWidth, body ? body.scrollWidth : 0, vw),
    height: Math.max(de.scrollHeight, body ? body.scrollHeight : 0, vh),
    vw,
    vh,
    dpr: window.devicePixelRatio || 1,
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    title: document.title,
    url: location.href
  };
}

// What tab capture photographs: the whole view including scrollbars, so use
// the inner size rather than the document's client box.
function pageViewMetrics() {
  return {
    w: window.innerWidth,
    h: window.innerHeight,
    dpr: window.devicePixelRatio || 1,
    title: document.title,
    url: location.href
  };
}

function pagePrepare() {
  const de = document.documentElement;
  const body = document.body;
  const saveProp = (el, prop) => [prop, el.style.getPropertyValue(prop), el.style.getPropertyPriority(prop)];
  const htmlProps = de && de.style ? [saveProp(de, 'scroll-behavior'), saveProp(de, 'scroll-snap-type')] : [];
  const bodyProps = body && body.style ? [saveProp(body, 'scroll-behavior'), saveProp(body, 'scroll-snap-type')] : [];
  window.__ssRestore = {
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    htmlProps,
    bodyProps,
    hidden: [],
    stickyHidden: false
  };
  if (de && de.style) {
    de.style.setProperty('scroll-behavior', 'auto', 'important');
    de.style.setProperty('scroll-snap-type', 'none', 'important');
  }
  if (body && body.style) {
    body.style.setProperty('scroll-behavior', 'auto', 'important');
    body.style.setProperty('scroll-snap-type', 'none', 'important');
  }
  return true;
}

function pageScrollTo(x, y) {
  window.scrollTo(x, y);
  const de = document.documentElement;
  const body = document.body;
  const quirks = document.compatMode === 'BackCompat' && body;
  const vw = Math.max(
    1,
    quirks ? body.clientWidth : Math.min(de.clientWidth || window.innerWidth, window.innerWidth)
  );
  const vh = Math.max(
    1,
    quirks ? body.clientHeight : Math.min(de.clientHeight || window.innerHeight, window.innerHeight)
  );
  return { x: window.scrollX, y: window.scrollY, vw, vh };
}

// Hide position:fixed / sticky elements so headers and cookie bars are not
// repeated on every stitched tile. The capture target (element mode) and its
// ancestors/descendants are always left alone. Read pass is separated from the
// write pass to avoid interleaved style/layout thrashing.
function pageHideSticky() {
  const state = window.__ssRestore;
  if (!state || state.stickyHidden) return 0;
  state.stickyHidden = true;
  const target = document.querySelector('[data-ss-capture-target]');
  const all = document.body ? document.body.querySelectorAll('*') : [];
  const toHide = [];
  for (const el of all) {
    const style = getComputedStyle(el);
    if (style.position !== 'fixed' && style.position !== 'sticky') continue;
    if (style.visibility === 'hidden' || style.display === 'none') continue;
    if (target && (el === target || el.contains(target) || target.contains(el))) continue;
    toHide.push(el);
  }
  for (const el of toHide) {
    state.hidden.push([
      el,
      el.style.getPropertyValue('visibility'),
      el.style.getPropertyPriority('visibility')
    ]);
    el.style.setProperty('visibility', 'hidden', 'important');
  }
  return state.hidden.length;
}

function pageRestore() {
  const state = window.__ssRestore;
  const marked = document.querySelector('[data-ss-capture-target]');
  if (marked) marked.removeAttribute('data-ss-capture-target');
  if (!state) return false;
  const restoreProp = (el, prop, val, prio) => {
    if (!el || !el.style) return;
    if (val) el.style.setProperty(prop, val, prio);
    else el.style.removeProperty(prop);
  };
  for (const [el, val, prio] of state.hidden) restoreProp(el, 'visibility', val, prio);
  for (const [prop, val, prio] of state.htmlProps) restoreProp(document.documentElement, prop, val, prio);
  if (document.body) {
    for (const [prop, val, prio] of state.bodyProps) restoreProp(document.body, prop, val, prio);
  }
  window.scrollTo(state.scrollX, state.scrollY);
  delete window.__ssRestore;
  return true;
}

function pageToast(text, isError) {
  if (!document.documentElement) return;
  const el = document.createElementNS('http://www.w3.org/1999/xhtml', 'div');
  if (!el.style) return;
  el.textContent = text;
  // Set via CSSOM properties rather than cssText so strict style-src-attr CSP won't block it.
  Object.assign(el.style, {
    position: 'fixed',
    zIndex: '2147483647',
    left: '50%',
    top: '24px',
    transform: 'translateX(-50%)',
    padding: '10px 16px',
    borderRadius: '10px',
    font: '500 13px/1.4 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif',
    color: '#fff',
    boxShadow: '0 8px 24px rgba(0,0,0,.28)',
    pointerEvents: 'none',
    background: isError ? '#c0392b' : '#111827'
  });
  document.documentElement.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

/* ------------------------------------------------------------------ *
 * Capture primitives
 * ------------------------------------------------------------------ */

let lastCaptureAt = 0;
const activeCaptures = new Set();

function isRetryableCaptureError(err) {
  const msg = (err && err.message) || '';
  return /MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND|quota|rate|readback/i.test(msg);
}

async function digestBuffer(buffer) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
  let hex = '';
  for (let i = 0; i < hash.length; i++) hex += hash[i].toString(16).padStart(2, '0');
  return hex;
}

// captureVisibleTab is rate limited (2 calls/sec), so pace and retry transient
// quota errors. It also photographs whatever tab is active, so re-check the
// target before every shot.
async function captureVisible(tab, minGap) {
  for (let attempt = 0; ; attempt++) {
    const wait = lastCaptureAt + minGap - Date.now();
    if (wait > 0) await sleep(wait);
    const live = await chrome.tabs.get(tab.id).catch(() => null);
    if (!live) throw new Error('That tab was closed before the capture finished.');
    if (!live.active) throw new Error('The tab changed during capture — nothing was saved.');
    try {
      lastCaptureAt = Date.now();
      const dataUrl = await chrome.tabs.captureVisibleTab(live.windowId, { format: 'png' });
      lastCaptureAt = Date.now();
      return dataUrl;
    } catch (err) {
      if (attempt >= 4 || !isRetryableCaptureError(err)) throw err;
      await sleep(Math.max(500, 250 * (attempt + 1)));
    }
  }
}

async function inject(tabId, func, args = []) {
  const [frame] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  return frame ? frame.result : undefined;
}

async function withTabLock(tabId, fn) {
  if (activeCaptures.has(tabId)) {
    throw new Error('A capture is already in progress on this tab.');
  }
  activeCaptures.add(tabId);
  try {
    return await fn();
  } finally {
    activeCaptures.delete(tabId);
  }
}

function outputScale(settings, dpr) {
  return settings.scale === 'css' ? 1 / dpr : 1;
}

/**
 * Scroll over a rectangle of the document (CSS px, page coordinates) and
 * stream tiles onto a single OffscreenCanvas (O(1) peak bitmap memory).
 * `rect === null` means the entire document.
 */
async function renderRegion(tab, settings, rect, opts = {}) {
  let cssInserted = false;
  let metrics;
  let stitcher = null;
  let completed = false;
  try {
    await chrome.scripting.insertCSS({ target: { tabId: tab.id }, css: SCROLLBAR_HIDE_CSS });
    cssInserted = true;
    await inject(tab.id, pagePrepare);
    // Measured after pagePrepare so the numbers match what will be captured.
    metrics = await inject(tab.id, pageMetrics);
    if (!metrics) throw new Error('Could not read page dimensions.');
    const raw = rect
      ? { ...rect }
      : { x: 0, y: 0, width: metrics.width, height: metrics.height };
    const left = Math.max(0, raw.x);
    const top = Math.max(0, raw.y);
    const right = Math.min(metrics.width, raw.x + raw.width);
    const bottom = Math.min(metrics.height, raw.y + raw.height);
    if (right - left < 1 || bottom - top < 1) {
      throw new Error('The selected element is outside the document bounds.');
    }
    const region = { x: left, y: top, width: right - left, height: bottom - top };
    const singleTile =
      region.width <= metrics.vw && region.height <= metrics.vh && opts.allowSingleTile !== false;

    const stepX = Math.max(50, metrics.vw);
    const stepY = Math.max(50, metrics.vh);
    const seen = new Set();
    const stops = [];
    for (let y = region.y; y < region.y + region.height; y += stepY) {
      for (let x = region.x; x < region.x + region.width; x += stepX) stops.push([x, y]);
    }
    if (!stops.length) stops.push([region.x, region.y]);
    if (stops.length > MAX_TILES) {
      throw new Error(`This page needs ${stops.length} screenshots to cover — too tall to stitch.`);
    }

    const scale = fitScale(region.width, region.height, outputScale(settings, metrics.dpr) * metrics.dpr) / metrics.dpr;
    stitcher = createStitcher({ width: region.width, height: region.height }, {
      dpr: metrics.dpr,
      scale,
      origin: { x: region.x, y: region.y },
      format: settings.format,
      quality: settings.quality
    });

    let first = true;
    let stickyHidden = false;
    let previousHash = null;
    for (const [x, y] of stops) {
      const pos = await inject(tab.id, pageScrollTo, [x, y]);
      if (!pos) throw new Error('Could not scroll the page.');
      const key = `${Math.round(pos.x)},${Math.round(pos.y)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // Hide fixed/sticky chrome once. For scrolled elements below the top of
      // the document, hide before tile 1 too (even if it fits in one viewport)
      // because scrolling aligns the element right under fixed top headers.
      if (settings.hideSticky && !stickyHidden && ((!singleTile && !first) || (rect && region.y > 0))) {
        await inject(tab.id, pageHideSticky);
        stickyHidden = true;
      }
      await sleep(first ? Math.max(settings.settle, 120) : settings.settle);
      const dataUrl = await captureVisible(tab, first ? 0 : 500);
      const buf = await dataUrlToBuffer(dataUrl);
      const hash = await digestBuffer(buf);
      // An occluded window stops painting, so a scrolled tile comes back as the
      // same stale frame — which would stitch into a silently wrong image.
      if (previousHash === hash) {
        const visible = await inject(tab.id, () => document.visibilityState === 'visible');
        if (!visible) {
          throw new Error('Keep this window in front — the page stopped redrawing mid-capture.');
        }
      }
      previousHash = hash;
      const bitmap = await createImageBitmap(new Blob([buf], { type: 'image/png' }));
      stitcher.draw({ bitmap, x: pos.x, y: pos.y, cssWidth: pos.vw, cssHeight: pos.vh });
      first = false;
    }
    completed = true;
  } finally {
    if (!completed && stitcher) stitcher.dispose();
    await inject(tab.id, pageRestore).catch(() => {});
    if (cssInserted) {
      await chrome.scripting.removeCSS({ target: { tabId: tab.id }, css: SCROLLBAR_HIDE_CSS }).catch(() => {});
    }
  }

  const image = await stitcher.finish();
  return { image, metrics };
}

async function captureViewport(tab, settings) {
  const metrics = await inject(tab.id, pageMetrics);
  if (!metrics) throw new Error('Could not read page dimensions.');
  const dataUrl = await captureVisible(tab, 0);
  const blob = await dataUrlToBlob(dataUrl);
  // Fast path: when capturing lossless PNG at native DPR with no scrollbar trim
  // needed, avoid decoding and re-encoding the PNG through OffscreenCanvas.
  if (settings.format === 'png' && settings.scale === 'device') {
    const pngSize = await readPngSize(blob);
    if (pngSize &&
        pngSize.width === Math.round(metrics.vw * metrics.dpr) &&
        pngSize.height === Math.round(metrics.vh * metrics.dpr)) {
      return { image: { blob, width: pngSize.width, height: pngSize.height }, metrics };
    }
  }
  const bitmap = await createImageBitmap(blob);
  const rect = { x: 0, y: 0, width: metrics.vw, height: metrics.vh };
  const image = await cropBitmap(bitmap, rect, {
    dpr: metrics.dpr,
    scale: outputScale(settings, metrics.dpr),
    format: settings.format,
    quality: settings.quality
  });
  return { image, metrics };
}

async function captureFullPage(tab, settings) {
  return renderRegion(tab, settings, null, { allowSingleTile: true });
}

// Region selected inside the viewport: one capture, then crop.
async function captureViewportRect(tab, settings, viewportRect) {
  const metrics = await inject(tab.id, pageMetrics);
  if (!metrics) throw new Error('Could not read page dimensions.');
  const dataUrl = await captureVisible(tab, 0);
  const blob = await dataUrlToBlob(dataUrl);
  const bitmap = await createImageBitmap(blob);
  const image = await cropBitmap(bitmap, viewportRect, {
    dpr: metrics.dpr,
    scale: outputScale(settings, metrics.dpr),
    format: settings.format,
    quality: settings.quality
  });
  return { image, metrics };
}

/* ------------------------------------------------------------------ *
 * Orchestration
 * ------------------------------------------------------------------ */

function assertCapturable(tab) {
  // `url` is only populated once activeTab has been granted; when it is empty
  // we let the capture proceed and surface whatever Chrome reports.
  const raw = tab.url || tab.pendingUrl || '';
  if (!raw) return tab;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return tab;
  }
  const isWebStore =
    parsed.hostname === 'chromewebstore.google.com' ||
    (parsed.hostname === 'chrome.google.com' && parsed.pathname.startsWith('/webstore'));
  if (RESTRICTED_PROTOCOLS.has(parsed.protocol) || isWebStore) {
    throw new Error('Chrome blocks extensions on this page. Try a regular http(s) page.');
  }
  return tab;
}

// The service worker has no window of its own, so fall back through the ways a
// caller can point at the tab it means.
async function resolveTab(tabId) {
  let tab = tabId != null ? await chrome.tabs.get(tabId).catch(() => null) : null;
  if (!tab) [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) throw new Error('No active tab.');
  return assertCapturable(tab);
}

// Strict re-check after a delay: never silently fall back to an unrelated tab.
async function requireTab(tabId, { requireActive = false } = {}) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new Error('That tab was closed before the capture started.');
  if (requireActive && !tab.active) {
    throw new Error('The tab changed during the delay — nothing was saved.');
  }
  return assertCapturable(tab);
}

async function setPendingSelection(tabId, mode) {
  const { pendingSelections } = await chrome.storage.session.get('pendingSelections');
  const next = { ...(pendingSelections || {}), [String(tabId)]: mode };
  await chrome.storage.session.set({ pendingSelections: next });
}

async function consumePendingSelection(tabId) {
  const { pendingSelections } = await chrome.storage.session.get('pendingSelections');
  if (!pendingSelections || !(String(tabId) in pendingSelections)) return null;
  const mode = pendingSelections[String(tabId)];
  const next = { ...pendingSelections };
  delete next[String(tabId)];
  await chrome.storage.session.set({ pendingSelections: next });
  return mode;
}

async function clearPendingSelection(tabId) {
  await consumePendingSelection(tabId);
}

// Open the preview tab next to the tab it came from; fall back to any window
// when that one is gone (a recorded tab may have been closed meanwhile).
async function openViewer(id, where, settings) {
  const url = chrome.runtime.getURL(
    `viewer/viewer.html?id=${encodeURIComponent(id)}${settings.after === 'download' ? '&auto=download' : ''}`
  );
  const active = settings.after !== 'download';
  if (where && where.windowId != null) {
    // `index` is per-window; pin it to the captured tab's window
    const created = await chrome.tabs
      .create({ url, active, windowId: where.windowId, index: where.index + 1 })
      .catch(() => null);
    if (created) return;
  }
  await chrome.tabs.create({ url, active });
}

async function finish({ image, metrics }, mode, tab, settings) {
  const meta = {
    id: crypto.randomUUID(),
    createdAt: Date.now(),
    mode,
    format: settings.format,
    width: image.width,
    height: image.height,
    dpr: metrics.dpr,
    title: metrics.title || tab.title || '',
    url: metrics.url || tab.url || ''
  };
  meta.filename = filenameFor(meta);
  await putShot({ ...meta, blob: image.blob, size: image.blob.size });
  await openViewer(meta.id, tab, settings);
  return { ok: true, id: meta.id, width: meta.width, height: meta.height, size: image.blob.size };
}

async function startSelection(mode, tab) {
  const alreadyLoaded = await inject(tab.id, () => Boolean(window.__ssOverlay));
  if (!alreadyLoaded) {
    await chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: ['content/overlay.css'] });
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/overlay.js'] });
  }
  await setPendingSelection(tab.id, mode);
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'ss-start', mode }, { frameId: 0 });
  } catch (err) {
    await clearPendingSelection(tab.id).catch(() => {});
    throw err;
  }
  return { ok: true, pending: true };
}

async function runCapture(mode, tabArg) {
  if (!VALID_CAPTURE_MODES.has(mode)) throw new Error(`Unknown capture mode: ${mode}`);
  const settings = await getSettings();
  let tab = assertCapturable(tabArg || (await resolveTab()));
  if (mode === 'area' || mode === 'element') return startSelection(mode, tab);
  return withTabLock(tab.id, async () => {
    if (settings.delay > 0) {
      await sleep(settings.delay * 1000);
      tab = await requireTab(tab.id, { requireActive: true });
    }
    const shot = mode === 'fullpage'
      ? await captureFullPage(tab, settings)
      : await captureViewport(tab, settings);
    return finish(shot, mode, tab, settings);
  });
}

async function completeSelection(msg, tabArg) {
  const mode = VALID_SELECTION_MODES.has(msg.mode) ? msg.mode : null;
  if (!mode) throw new Error('Invalid selection mode.');
  const expectedMode = await consumePendingSelection(tabArg.id);
  if (!expectedMode || expectedMode !== mode) {
    throw new Error('No active selection for this tab.');
  }
  const needsScroll = Boolean(msg.needsScroll);
  const rect = validateRect(needsScroll ? msg.pageRect : msg.viewportRect);
  const settings = await getSettings();
  let tab = assertCapturable(tabArg);
  return withTabLock(tab.id, async () => {
    try {
      if (settings.delay > 0) {
        await sleep(settings.delay * 1000);
        tab = await requireTab(tab.id, { requireActive: true });
      }
      const shot = needsScroll
        ? await renderRegion(tab, settings, rect)
        : await captureViewportRect(tab, settings, rect);
      return await finish(shot, mode, tab, settings);
    } catch (err) {
      if (needsScroll) {
        await inject(tab.id, () => {
          const marked = document.querySelector('[data-ss-capture-target]');
          if (marked) marked.removeAttribute('data-ss-capture-target');
        }).catch(() => {});
      }
      throw err;
    }
  });
}

/* ------------------------------------------------------------------ *
 * Video recording
 *
 * captureVisibleTab is capped at two shots a second, so video goes through
 * chrome.tabCapture instead: the worker obtains a stream id for the tab and an
 * offscreen document (offscreen/recorder.js) turns it into a MediaStream and
 * runs MediaRecorder. The worker may be shut down while a recording runs, so
 * the only state it keeps lives in chrome.storage.session.
 * ------------------------------------------------------------------ */

const OFFSCREEN_URL = 'offscreen/recorder.html';
const MAX_VIDEO_SIDE = 4096;
const MAX_H264_AREA = 4096 * 2160; // H.264 Level 5.2 ceiling

let startingRecording = false;
let activeStopPromise = null;
let cancelPendingRecordDelay = null;

async function getRecording() {
  const { recording } = await chrome.storage.session.get('recording');
  return recording || null;
}

async function setRecording(recording) {
  if (recording) await chrome.storage.session.set({ recording });
  else await chrome.storage.session.remove('recording');
  await refreshBadge();
}

// Everything the page paints ends up in the recording, so the only feedback
// while recording is the toolbar button itself: a REC badge and a hover title.
async function refreshBadge() {
  const recording = await getRecording();
  await chrome.action.setBadgeBackgroundColor({ color: '#d93025' });
  await chrome.action.setBadgeText({ text: recording ? 'REC' : '' });
  let title = 'Screenshot Studio';
  if (recording) {
    const cmd = (await chrome.commands.getAll()).find((c) => c.name === 'record-viewport');
    title = `Recording… click to stop${cmd && cmd.shortcut ? ` (${cmd.shortcut})` : ''}`;
  }
  await chrome.action.setTitle({ title });
}

async function ensureOffscreen() {
  const open = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (open.length) return false;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['USER_MEDIA'],
    justification: 'Record the tab as video with MediaRecorder'
  });
  return true;
}

async function closeOffscreen() {
  await chrome.offscreen.closeDocument().catch(() => {});
}

// The offscreen document's listener may not be registered the instant
// createDocument resolves, so retry while nobody answers.
async function sendToOffscreen(msg, retries = 5) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await chrome.runtime.sendMessage({ target: 'offscreen', ...msg });
      if (res !== undefined) return res;
    } catch (err) {
      if (attempt >= retries) throw err;
    }
    if (attempt >= retries) throw new Error('The recorder did not respond.');
    await sleep(100 * (attempt + 1));
  }
}

function fitVideoDimensions(rawW, rawH, format) {
  let factor = 1;
  const maxSide = Math.max(rawW, rawH);
  if (maxSide > MAX_VIDEO_SIDE) factor = Math.min(factor, MAX_VIDEO_SIDE / maxSide);
  if (format === 'mp4') {
    const area = rawW * factor * rawH * factor;
    if (area > MAX_H264_AREA) factor *= Math.sqrt(MAX_H264_AREA / area);
  }
  // H.264 encoders require even dimensions.
  const width = Math.max(2, Math.floor((rawW * factor) / 2) * 2);
  const height = Math.max(2, Math.floor((rawH * factor) / 2) * 2);
  return { width, height };
}

async function startRecording(tab, settings) {
  const view = await inject(tab.id, pageViewMetrics);
  if (!view) throw new Error('Could not read page dimensions.');
  const scale = settings.scale === 'css' ? 1 : view.dpr;
  const { width, height } = fitVideoDimensions(view.w * scale, view.h * scale, settings.videoFormat);

  // Obtain streamId before creating the offscreen document so permission
  // failures don't spin up and tear down an offscreen document unnecessarily.
  const id = crypto.randomUUID();
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
  const createdOffscreen = await ensureOffscreen();
  let res;
  try {
    res = await sendToOffscreen({
      type: 'rec-start',
      streamId,
      id,
      width,
      height,
      fps: settings.fps,
      format: settings.videoFormat,
      audio: settings.audio,
      meta: { dpr: view.dpr, title: view.title || tab.title || '', url: view.url || tab.url || '' }
    });
  } catch (err) {
    if (createdOffscreen) await closeOffscreen();
    throw err;
  }
  if (!res.ok) {
    if (createdOffscreen) await closeOffscreen();
    throw new Error(res.error || 'Recording could not start.');
  }
  // No in-page toast here on purpose: it would be the first thing in the video.
  await setRecording({ id, tabId: tab.id, windowId: tab.windowId, index: tab.index, startedAt: Date.now() });
  return { ok: true, recording: true };
}

function stopRecording() {
  if (activeStopPromise) return activeStopPromise;
  activeStopPromise = (async () => {
    const recording = await getRecording();
    let result;
    try {
      result = await sendToOffscreen({ type: 'rec-stop' }, 1);
    } catch (err) {
      await setRecording(null);
      await closeOffscreen();
      if (recording && recording.id) await deleteChunks(recording.id).catch(() => {});
      throw new Error('The recorder is no longer running — nothing was saved.');
    }
    return recordingFinished(result, recording);
  })().finally(() => {
    activeStopPromise = null;
  });
  return activeStopPromise;
}

async function recordingFinished(result, recording) {
  await setRecording(null);
  await closeOffscreen();
  if (!result || !result.ok) throw new Error((result && result.error) || 'Recording failed.');
  const settings = await getSettings();
  await openViewer(result.meta.id, recording, settings);
  const { id, width, height, size, duration } = result.meta;
  return { ok: true, id, width, height, size, duration };
}

function sleepCancellable(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cancelPendingRecordDelay = null;
      resolve(false);
    }, ms);
    cancelPendingRecordDelay = () => {
      clearTimeout(timer);
      cancelPendingRecordDelay = null;
      resolve(true);
    };
  });
}

// One entry point for the popup button and the keyboard shortcut: a second
// invocation stops whatever is recording, whichever tab is in front now.
async function toggleRecording(tabId) {
  if (cancelPendingRecordDelay) {
    cancelPendingRecordDelay();
    return { ok: true, cancelled: true };
  }
  if (activeStopPromise) return activeStopPromise;
  if (startingRecording) throw new Error('Recording is already starting.');
  if (await getRecording()) return stopRecording();

  startingRecording = true;
  try {
    const settings = await getSettings();
    let tab = await resolveTab(tabId);
    if (settings.delay > 0) {
      const cancelled = await sleepCancellable(settings.delay * 1000);
      if (cancelled) return { ok: true, cancelled: true };
      tab = await requireTab(tab.id);
    }
    return await startRecording(tab, settings);
  } finally {
    startingRecording = false;
  }
}

async function reportError(tabId, err) {
  const message = err && err.message ? err.message : String(err);
  await chrome.action.setBadgeText({ text: '!' });
  await chrome.action.setBadgeBackgroundColor({ color: '#c0392b' });
  setTimeout(() => refreshBadge().catch(() => {}), 4000);
  if (tabId != null) await inject(tabId, pageToast, [`Capture failed: ${message}`, true]).catch(() => {});
  return message;
}

function isExtensionSender(sender) {
  return sender &&
    sender.id === chrome.runtime.id &&
    typeof sender.url === 'string' &&
    sender.url.startsWith(EXT_ORIGIN);
}

function isContentScriptSender(sender) {
  return sender && sender.id === chrome.runtime.id && sender.tab != null && sender.frameId === 0;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Messages for the offscreen recorder are answered there, not here.
  if (!msg || msg.target === 'offscreen') return false;
  if (!sender || sender.id !== chrome.runtime.id) return false;
  (async () => {
    switch (msg.type) {
      case 'ss-selection': {
        if (!isContentScriptSender(sender)) throw new Error('Unauthorized sender.');
        return completeSelection(msg, sender.tab);
      }
      case 'ss-cancel': {
        if (!isContentScriptSender(sender)) throw new Error('Unauthorized sender.');
        await clearPendingSelection(sender.tab.id);
        return { ok: true, cancelled: true };
      }
      case 'capture': {
        if (!isExtensionSender(sender)) throw new Error('Unauthorized sender.');
        return runCapture(msg.mode, await resolveTab(msg.tabId));
      }
      case 'record': {
        if (!isExtensionSender(sender)) throw new Error('Unauthorized sender.');
        return toggleRecording(msg.tabId);
      }
      case 'get-recording': {
        if (!isExtensionSender(sender)) throw new Error('Unauthorized sender.');
        return { ok: true, recording: await getRecording() };
      }
      case 'rec-finished': {
        if (!isExtensionSender(sender)) throw new Error('Unauthorized sender.');
        // Sent by the offscreen document when the stream ended on its own.
        // An explicit stop has already cleared the state and opened the viewer.
        if (activeStopPromise) return { ok: true };
        const recording = await getRecording();
        if (!recording || activeStopPromise) return { ok: true };
        activeStopPromise = recordingFinished(msg.result, recording).finally(() => {
          activeStopPromise = null;
        });
        return activeStopPromise;
      }
      case 'get-settings': {
        if (!isExtensionSender(sender)) throw new Error('Unauthorized sender.');
        return { ok: true, settings: await getSettings(), defaults: DEFAULTS };
      }
      case 'set-settings': {
        if (!isExtensionSender(sender)) throw new Error('Unauthorized sender.');
        const settings = sanitizeSettings({ ...(await getSettings()), ...(msg.settings || {}) });
        await chrome.storage.local.set({ settings });
        return { ok: true, settings };
      }
      default:
        throw new Error(`Unknown message: ${msg.type}`);
    }
  })()
    .then(sendResponse)
    .catch(async (err) => {
      const tabId = msg.type === 'ss-selection' && sender.tab ? sender.tab.id : undefined;
      const message = await reportError(tabId, err);
      sendResponse({ ok: false, error: message });
    });
  return true;
});

chrome.commands.onCommand.addListener(async (command, commandTab) => {
  const map = {
    'capture-viewport': 'viewport',
    'capture-fullpage': 'fullpage',
    'capture-area': 'area',
    'record-viewport': 'record'
  };
  const mode = map[command];
  if (!mode) return;
  let tab = commandTab;
  try {
    if (mode === 'record') {
      await toggleRecording(commandTab ? commandTab.id : undefined);
      return;
    }
    tab = commandTab || (await resolveTab());
    await runCapture(mode, tab);
  } catch (err) {
    await reportError(tab ? tab.id : undefined, err);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  clearPendingSelection(tabId).catch(() => {});
});

// The badge outlives the worker; make sure it matches the stored state, and
// sweep any orphaned video chunks from prior crashed/reloaded recordings.
refreshBadge().catch(() => {});
getRecording()
  .then((r) => pruneOrphanedChunks(r && r.id ? [r.id] : []))
  .catch(() => {});
