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

/* ---------------- settings ---------------- */

const controls = ['format', 'quality', 'scale', 'delay', 'after', 'hideSticky'];

function applySettings(settings) {
  $('#format').value = settings.format;
  $('#quality').value = settings.quality;
  $('#quality-out').value = `${Math.round(settings.quality * 100)}%`;
  $('#scale').value = settings.scale;
  $('#delay').value = String(settings.delay);
  $('#after').value = settings.after;
  $('#hideSticky').checked = settings.hideSticky;
  $('#quality-row').hidden = settings.format === 'png';
}

function readSettings() {
  return {
    format: $('#format').value,
    quality: Number($('#quality').value),
    scale: $('#scale').value,
    delay: Number($('#delay').value),
    after: $('#after').value,
    hideSticky: $('#hideSticky').checked
  };
}

document.addEventListener('change', async (e) => {
  if (!controls.includes(e.target.id)) return;
  const { settings } = await send({ type: 'set-settings', settings: readSettings() });
  applySettings(settings);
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

/* ---------------- capture ---------------- */

const busyText = {
  viewport: 'Capturing visible area…',
  fullpage: 'Scrolling and stitching…',
  area: 'Drag to select an area…',
  element: 'Click the element to capture…'
};

document.querySelectorAll('.mode').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const mode = btn.dataset.mode;
    document.querySelectorAll('.mode').forEach((b) => (b.disabled = true));
    setStatus(busyText[mode]);
    // The popup knows which tab it was opened over; the worker does not.
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const res = await send({ type: 'capture', mode, tabId: tab && tab.id })
      .catch((err) => ({ ok: false, error: err.message }));
    if (!res || !res.ok) {
      document.querySelectorAll('.mode').forEach((b) => (b.disabled = false));
      setStatus((res && res.error) || 'Capture failed.', true);
      return;
    }
    if (res.pending) {
      window.close();
      return;
    }
    setStatus(`Captured ${res.width} × ${res.height} · ${formatBytes(res.size)}`);
  });
});

/* ---------------- recent ---------------- */

async function loadRecent() {
  // Read IndexedDB straight from the popup: extension pages share the origin,
  // and chrome.runtime messages are JSON-serialized (Blobs would not survive).
  const shots = await listShots();
  const list = $('#recent-list');
  list.textContent = '';
  if (!shots.length) return;
  $('#recent').hidden = false;
  for (const shot of shots.slice(0, 5)) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = shot.title || shot.url || shot.filename;
    const dim = document.createElement('span');
    dim.className = 'dim';
    dim.textContent = `${shot.width}×${shot.height}`;
    btn.append(name, dim);
    btn.addEventListener('click', () => {
      chrome.tabs.create({ url: chrome.runtime.getURL(`viewer/viewer.html?id=${shot.id}`) });
      window.close();
    });
    li.append(btn);
    list.append(li);
  }
}

(async () => {
  const { settings } = await send({ type: 'get-settings' });
  applySettings(settings);
  loadRecent();
})();
