import { putShot, getShot, listShots, deleteShot } from './lib/store.js';
import { dataUrlToBitmap, stitchTiles, cropBitmap, fitScale } from './lib/imaging.js';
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

// Roughly 150 screens; anything beyond that is an infinite-scroll page whose
// stitched image would exceed Chrome's canvas limits anyway.
const MAX_TILES = 150;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULTS, ...(settings || {}) };
}

/* ------------------------------------------------------------------ *
 * Functions below run in the page (isolated world) via chrome.scripting
 * They must be fully self-contained.
 * ------------------------------------------------------------------ */

function pageMetrics() {
  const de = document.documentElement;
  const body = document.body;
  return {
    width: Math.max(de.scrollWidth, body ? body.scrollWidth : 0, de.clientWidth),
    height: Math.max(de.scrollHeight, body ? body.scrollHeight : 0, de.clientHeight),
    vw: de.clientWidth,
    vh: de.clientHeight,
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
  // Paint scrollbars transparent instead of hiding them: overlay scrollbars
  // would otherwise be caught mid-fade in a tile, and `display: none` would
  // reflow pages that use classic scrollbars.
  const style = document.createElement('style');
  style.textContent = `
    ::-webkit-scrollbar, ::-webkit-scrollbar-thumb, ::-webkit-scrollbar-track,
    ::-webkit-scrollbar-corner { background: transparent !important; }
    ::-webkit-scrollbar-thumb { box-shadow: none !important; border-color: transparent !important; }
    html { scrollbar-color: transparent transparent !important; }
  `;
  de.appendChild(style);
  window.__ssRestore = {
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    htmlScrollBehavior: de.style.scrollBehavior,
    bodyScrollBehavior: body ? body.style.scrollBehavior : '',
    style,
    hidden: []
  };
  de.style.scrollBehavior = 'auto';
  if (body) body.style.scrollBehavior = 'auto';
  return true;
}

function pageScrollTo(x, y) {
  window.scrollTo(x, y);
  const de = document.documentElement;
  return { x: window.scrollX, y: window.scrollY, vw: de.clientWidth, vh: de.clientHeight };
}

// Hide position:fixed / sticky elements so headers and cookie bars are not
// repeated on every stitched tile. The capture target (element mode) and its
// ancestors are always left alone.
function pageHideSticky() {
  const state = window.__ssRestore;
  if (!state || state.hidden.length) return 0;
  const target = document.querySelector('[data-ss-capture-target]');
  const all = document.body ? document.body.querySelectorAll('*') : [];
  for (const el of all) {
    const style = getComputedStyle(el);
    if (style.position !== 'fixed' && style.position !== 'sticky') continue;
    if (style.visibility === 'hidden' || style.display === 'none') continue;
    if (target && (el === target || el.contains(target) || target.contains(el))) continue;
    state.hidden.push([el, el.style.visibility]);
    el.style.setProperty('visibility', 'hidden', 'important');
  }
  return state.hidden.length;
}

function pageRestore() {
  const state = window.__ssRestore;
  if (!state) return false;
  for (const [el, visibility] of state.hidden) el.style.visibility = visibility;
  if (state.style) state.style.remove();
  document.documentElement.style.scrollBehavior = state.htmlScrollBehavior;
  if (document.body) document.body.style.scrollBehavior = state.bodyScrollBehavior;
  window.scrollTo(state.scrollX, state.scrollY);
  const marked = document.querySelector('[data-ss-capture-target]');
  if (marked) marked.removeAttribute('data-ss-capture-target');
  delete window.__ssRestore;
  return true;
}

function pageToast(text, isError) {
  const el = document.createElement('div');
  el.textContent = text;
  el.style.cssText = [
    'position:fixed', 'z-index:2147483647', 'left:50%', 'top:24px',
    'transform:translateX(-50%)', 'padding:10px 16px', 'border-radius:10px',
    'font:500 13px/1.4 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif',
    'color:#fff', 'box-shadow:0 8px 24px rgba(0,0,0,.28)', 'pointer-events:none',
    `background:${isError ? '#c0392b' : '#111827'}`
  ].join(';');
  document.documentElement.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

/* ------------------------------------------------------------------ *
 * Capture primitives
 * ------------------------------------------------------------------ */

let lastCaptureAt = 0;

// captureVisibleTab is rate limited (2 calls/sec), so pace and retry. It also
// photographs whatever tab is active, so re-check the target before every shot:
// switching tabs mid-stitch would otherwise splice another page into the image.
async function captureVisible(tab, minGap) {
  for (let attempt = 0; ; attempt++) {
    const wait = lastCaptureAt + minGap - Date.now();
    if (wait > 0) await sleep(wait);
    const live = await chrome.tabs.get(tab.id).catch(() => null);
    if (!live) throw new Error('That tab was closed before the capture finished.');
    if (!live.active) throw new Error('The tab changed during capture — nothing was saved.');
    try {
      lastCaptureAt = Date.now();
      return await chrome.tabs.captureVisibleTab(live.windowId, { format: 'png' });
    } catch (err) {
      if (attempt >= 4) throw err;
      await sleep(250 * (attempt + 1));
    }
  }
}

async function inject(tabId, func, args = []) {
  const [frame] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  return frame ? frame.result : undefined;
}

function outputScale(settings, dpr) {
  return settings.scale === 'css' ? 1 / dpr : 1;
}

/**
 * Scroll over a rectangle of the document (CSS px, page coordinates) and
 * stitch the tiles. `rect === null` means the entire document.
 */
async function renderRegion(tab, settings, rect, opts = {}) {
  await inject(tab.id, pagePrepare);
  const tiles = [];
  let metrics;
  let region;
  let complete = false;
  try {
    // Measured after pagePrepare so the numbers match what will be captured.
    metrics = await inject(tab.id, pageMetrics);
    region = rect
      ? { ...rect }
      : { x: 0, y: 0, width: metrics.width, height: metrics.height };
    // An element can start off the left/top edge of the document; drop the part
    // that isn't there rather than padding the image with blank pixels.
    if (region.x < 0) { region.width += region.x; region.x = 0; }
    if (region.y < 0) { region.height += region.y; region.y = 0; }
    region.width = Math.max(1, Math.min(region.width, metrics.width - region.x));
    region.height = Math.max(1, Math.min(region.height, metrics.height - region.y));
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

    let first = true;
    let previous = null;
    for (const [x, y] of stops) {
      const pos = await inject(tab.id, pageScrollTo, [x, y]);
      const key = `${pos.x},${pos.y}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!first && settings.hideSticky && !singleTile) await inject(tab.id, pageHideSticky);
      await sleep(first ? Math.max(settings.settle, 120) : settings.settle);
      const dataUrl = await captureVisible(tab, first ? 0 : 500);
      // An occluded window stops painting, so a scrolled tile comes back as the
      // same stale frame — which would stitch into a silently wrong image. Two
      // identical tiles are legitimate on a uniform page, so only treat it as a
      // failure when the tab also reports itself hidden.
      if (previous === dataUrl) {
        const visible = await inject(tab.id, () => document.visibilityState === 'visible');
        if (!visible) {
          throw new Error('Keep this window in front — the page stopped redrawing mid-capture.');
        }
      }
      previous = dataUrl;
      const bitmap = await dataUrlToBitmap(dataUrl);
      tiles.push({ bitmap, x: pos.x, y: pos.y, cssWidth: pos.vw, cssHeight: pos.vh });
      first = false;
    }
    complete = true;
  } finally {
    await inject(tab.id, pageRestore).catch(() => {});
    // stitchTiles closes the bitmaps it draws; on failure nobody else will.
    if (!complete) for (const tile of tiles) tile.bitmap.close();
  }

  const scale = fitScale(region.width, region.height, outputScale(settings, metrics.dpr) * metrics.dpr) / metrics.dpr;
  return stitchTiles(tiles, { width: region.width, height: region.height }, {
    dpr: metrics.dpr,
    scale,
    origin: { x: region.x, y: region.y },
    format: settings.format,
    quality: settings.quality
  });
}

async function captureViewport(tab, settings) {
  const metrics = await inject(tab.id, pageMetrics);
  const dataUrl = await captureVisible(tab, 0);
  const bitmap = await dataUrlToBitmap(dataUrl);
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
  const metrics = await inject(tab.id, pageMetrics);
  const image = await renderRegion(tab, settings, null, { allowSingleTile: true });
  return { image, metrics };
}

// Region selected inside the viewport: one capture, then crop.
async function captureViewportRect(tab, settings, viewportRect) {
  const metrics = await inject(tab.id, pageMetrics);
  const dataUrl = await captureVisible(tab, 0);
  const bitmap = await dataUrlToBitmap(dataUrl);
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
  const url = tab.url || tab.pendingUrl || '';
  if (/^(chrome|edge|about|devtools|chrome-extension|view-source):/.test(url) ||
      url.startsWith('https://chromewebstore.google.com')) {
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

// Open the preview tab next to the tab it came from; fall back to any window
// when that one is gone (a recorded tab may have been closed meanwhile).
async function openViewer(id, where, settings) {
  const url = chrome.runtime.getURL(
    `viewer/viewer.html?id=${id}${settings.after === 'download' ? '&auto=download' : ''}`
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
  await chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: ['content/overlay.css'] });
  await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/overlay.js'] });
  await chrome.tabs.sendMessage(tab.id, { type: 'ss-start', mode });
  return { ok: true, pending: true };
}

async function runCapture(mode, tabArg) {
  const settings = await getSettings();
  const tab = assertCapturable(tabArg || (await resolveTab()));
  if (mode === 'area' || mode === 'element') return startSelection(mode, tab);
  if (settings.delay > 0) await sleep(settings.delay * 1000);
  const shot = mode === 'fullpage'
    ? await captureFullPage(tab, settings)
    : await captureViewport(tab, settings);
  return finish(shot, mode, tab, settings);
}

async function completeSelection(msg, tab) {
  const settings = await getSettings();
  if (msg.delay || settings.delay) await sleep((msg.delay || settings.delay) * 1000);
  const shot = msg.needsScroll
    ? await renderRegion(tab, settings, msg.pageRect)
    : await captureViewportRect(tab, settings, msg.viewportRect);
  if (!msg.needsScroll) {
    await inject(tab.id, pageRestore).catch(() => {});
  }
  return finish(shot, msg.mode, tab, settings);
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
  if (open.length) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['USER_MEDIA'],
    justification: 'Record the tab as video with MediaRecorder'
  });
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

async function startRecording(tab, settings) {
  const view = await inject(tab.id, pageViewMetrics);
  const scale = settings.scale === 'css' ? 1 : view.dpr;
  // H.264 encoders want even dimensions.
  const width = Math.max(2, Math.floor((view.w * scale) / 2) * 2);
  const height = Math.max(2, Math.floor((view.h * scale) / 2) * 2);

  await ensureOffscreen();
  let res;
  try {
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    res = await sendToOffscreen({
      type: 'rec-start',
      streamId,
      id: crypto.randomUUID(),
      width,
      height,
      fps: settings.fps,
      format: settings.videoFormat,
      audio: settings.audio,
      meta: { dpr: view.dpr, title: view.title || tab.title || '', url: view.url || tab.url || '' }
    });
  } catch (err) {
    await closeOffscreen();
    throw err;
  }
  if (!res.ok) {
    await closeOffscreen();
    throw new Error(res.error || 'Recording could not start.');
  }
  // No in-page toast here on purpose: it would be the first thing in the video.
  await setRecording({ tabId: tab.id, windowId: tab.windowId, index: tab.index, startedAt: Date.now() });
  return { ok: true, recording: true };
}

async function stopRecording() {
  const recording = await getRecording();
  let result;
  try {
    result = await sendToOffscreen({ type: 'rec-stop' }, 1);
  } catch (err) {
    await setRecording(null);
    await closeOffscreen();
    throw new Error('The recorder is no longer running — nothing was saved.');
  }
  return recordingFinished(result, recording);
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

// One entry point for the popup button and the keyboard shortcut: a second
// invocation stops whatever is recording, whichever tab is in front now.
async function toggleRecording(tabId) {
  if (await getRecording()) return stopRecording();
  const settings = await getSettings();
  const tab = await resolveTab(tabId);
  if (settings.delay > 0) await sleep(settings.delay * 1000);
  return startRecording(tab, settings);
}

async function reportError(tabId, err) {
  const message = err && err.message ? err.message : String(err);
  await chrome.action.setBadgeText({ text: '!' });
  await chrome.action.setBadgeBackgroundColor({ color: '#c0392b' });
  setTimeout(() => refreshBadge().catch(() => {}), 4000);
  if (tabId != null) await inject(tabId, pageToast, [`Capture failed: ${message}`, true]).catch(() => {});
  return message;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Messages for the offscreen recorder are answered there, not here.
  if (!msg || msg.target === 'offscreen') return false;
  (async () => {
    switch (msg.type) {
      case 'capture':
        return runCapture(msg.mode, await resolveTab(msg.tabId));
      case 'ss-selection': {
        const tab = sender.tab || (await resolveTab());
        return completeSelection(msg, tab);
      }
      case 'ss-cancel':
        return { ok: true, cancelled: true };
      case 'record':
        return toggleRecording(msg.tabId);
      case 'get-recording':
        return { ok: true, recording: await getRecording() };
      case 'rec-finished': {
        // Sent by the offscreen document when the stream ended on its own.
        // An explicit stop has already cleared the state and opened the viewer.
        const recording = await getRecording();
        if (!recording) return { ok: true };
        return recordingFinished(msg.result, recording);
      }
      case 'get-shot': {
        const shot = await getShot(msg.id);
        if (!shot) throw new Error('That capture is no longer available.');
        return { ok: true, shot };
      }
      case 'list-shots':
        return { ok: true, shots: (await listShots()).map(({ blob, ...rest }) => rest) };
      case 'delete-shot':
        await deleteShot(msg.id);
        return { ok: true };
      case 'get-settings':
        return { ok: true, settings: await getSettings(), defaults: DEFAULTS };
      case 'set-settings': {
        const settings = { ...(await getSettings()), ...msg.settings };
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

// The badge outlives the worker; make sure it matches the stored state.
refreshBadge().catch(() => {});
