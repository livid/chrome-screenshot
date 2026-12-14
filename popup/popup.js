import { listShots } from '../lib/store.js';

const $ = (sel) => document.querySelector(sel);
const status = $('#status');

const send = (msg) => chrome.runtime.sendMessage(msg);

function setStatus(text, isError = false) {
  status.textContent = text;
  status.classList.toggle('error', isError);
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function formatClock(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/* ---------------- settings ---------------- */

const controls = ['format', 'quality', 'scale', 'delay', 'after', 'hideSticky', 'videoFormat', 'fps', 'audio'];
const COMMAND_MODES = {
  'capture-viewport': 'viewport',
  'capture-fullpage': 'fullpage',
  'capture-area': 'area',
  'record-viewport': 'record'
};
const shortcuts = { viewport: '', fullpage: '', area: '', record: '' };
let settingsLoaded = false;

function applySettings(settings) {
  if (!settings) return;
  $('#format').value = settings.format;
  $('#quality').value = settings.quality;
  $('#quality-out').value = `${Math.round(settings.quality * 100)}%`;
  $('#scale').value = settings.scale;
  $('#delay').value = String(settings.delay);
  $('#after').value = settings.after;
  $('#hideSticky').checked = settings.hideSticky;
  $('#videoFormat').value = settings.videoFormat;
  $('#fps').value = String(settings.fps);
  $('#audio').checked = settings.audio;
  $('#quality-row').hidden = settings.format === 'png';
  settingsLoaded = true;
}

function readSettings() {
  return {
    format: $('#format').value,
    quality: Number($('#quality').value),
    scale: $('#scale').value,
    delay: Number($('#delay').value),
    after: $('#after').value,
    hideSticky: $('#hideSticky').checked,
    videoFormat: $('#videoFormat').value,
    fps: Number($('#fps').value),
    audio: $('#audio').checked
  };
}

document.addEventListener('change', async (e) => {
  if (!settingsLoaded || !controls.includes(e.target.id)) return;
  const res = await send({ type: 'set-settings', settings: readSettings() })
    .catch((err) => ({ ok: false, error: err.message }));
  if (res && res.ok && res.settings) {
    applySettings(res.settings);
  } else {
    setStatus((res && res.error) || 'Could not save settings.', true);
  }
});

$('#quality').addEventListener('input', (e) => {
  $('#quality-out').value = `${Math.round(Number(e.target.value) * 100)}%`;
});

$('#toggle-settings').addEventListener('click', () => {
  const panel = $('#settings');
  panel.hidden = !panel.hidden;
});

$('#shortcuts').addEventListener('click', () => {
  chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  window.close();
});

/* ---------------- recording state ---------------- */

let recTimer = null;

// While a recording runs the Record button turns into Stop and its shortcut
// slot shows the elapsed time.
function renderRecording(recording) {
  const btn = $('#record');
  const kbd = btn.querySelector('.kbd');
  btn.classList.toggle('recording', !!recording);
  btn.querySelector('.label').textContent = recording ? 'Stop recording' : 'Record video';
  clearInterval(recTimer);
  if (!recording) {
    kbd.textContent = shortcuts.record;
    return;
  }
  const tick = () => { kbd.textContent = formatClock((Date.now() - recording.startedAt) / 1000); };
  tick();
  recTimer = setInterval(tick, 500);
}

/* ---------------- capture ---------------- */

const busyText = {
  viewport: 'Capturing visible area…',
  fullpage: 'Scrolling and stitching…',
  area: 'Drag to select an area…',
  element: 'Click the element to capture…',
  record: 'Starting recording…'
};

const setBusy = (busy) => document.querySelectorAll('.mode').forEach((b) => (b.disabled = busy));

document.querySelectorAll('.mode').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const mode = btn.dataset.mode;
    const stopping = mode === 'record' && btn.classList.contains('recording');
    setBusy(true);
    setStatus(stopping ? 'Finishing recording…' : busyText[mode]);
    // The popup knows which tab it was opened over; the worker does not.
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const tabId = tab && tab.id;
    const res = await send(mode === 'record' ? { type: 'record', tabId } : { type: 'capture', mode, tabId })
      .catch((err) => ({ ok: false, error: err.message }));
    setBusy(false);
    if (!res || !res.ok) {
      setStatus((res && res.error) || 'Capture failed.', true);
      if (mode === 'record') {
        const state = await send({ type: 'get-recording' }).catch(() => null);
        if (state && state.ok) renderRecording(state.recording);
      }
      return;
    }
    if (res.cancelled) {
      renderRecording(null);
      setStatus('Cancelled.');
      return;
    }
    if (res.pending || res.recording) {
      window.close();
      return;
    }
    loadRecent().catch(() => {});
    if (mode === 'record') {
      renderRecording(null);
      setStatus(`Recorded ${formatClock(res.duration)} · ${res.width} × ${res.height} · ${formatBytes(res.size)}`);
      return;
    }
    setStatus(`Captured ${res.width} × ${res.height} · ${formatBytes(res.size)}`);
  });
});

/* ---------------- recent ---------------- */

async function loadRecent() {
  // Read IndexedDB metadata straight from the popup (blobs live in a separate store).
  const shots = await listShots();
  const list = $('#recent-list');
  list.textContent = '';
  $('#recent').hidden = !shots.length;
  if (!shots.length) return;
  for (const shot of shots.slice(0, 5)) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = shot.title || shot.url || shot.filename;
    const dim = document.createElement('span');
    dim.className = 'dim';
    dim.textContent = shot.mode === 'video'
      ? `▶ ${formatClock(shot.duration)}`
      : `${shot.width}×${shot.height}`;
    btn.append(name, dim);
    btn.addEventListener('click', () => {
      chrome.tabs.create({ url: chrome.runtime.getURL(`viewer/viewer.html?id=${encodeURIComponent(shot.id)}`) });
      window.close();
    });
    li.append(btn);
    list.append(li);
  }
}

async function loadShortcuts() {
  const cmds = await chrome.commands.getAll().catch(() => []);
  for (const cmd of cmds) {
    const mode = COMMAND_MODES[cmd.name];
    if (!mode) continue;
    shortcuts[mode] = cmd.shortcut || '';
    const el = document.querySelector(`.mode[data-mode="${mode}"] .kbd`);
    if (el && !(mode === 'record' && $('#record').classList.contains('recording'))) {
      el.textContent = shortcuts[mode];
    }
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session' || !changes.recording) return;
  renderRecording(changes.recording.newValue || null);
  if (!changes.recording.newValue) loadRecent().catch(() => {});
});

(async () => {
  try {
    const [settingsRes, recRes] = await Promise.all([
      send({ type: 'get-settings' }),
      send({ type: 'get-recording' }),
      loadShortcuts()
    ]);
    if (settingsRes && settingsRes.ok) applySettings(settingsRes.settings);
    else setStatus((settingsRes && settingsRes.error) || 'Could not load settings.', true);
    renderRecording(recRes && recRes.ok ? recRes.recording : null);
  } catch (err) {
    setStatus(err && err.message ? err.message : 'Could not initialize popup.', true);
  }
  loadRecent().catch(() => {});
})();
