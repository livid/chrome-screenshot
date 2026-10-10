import { getShot, deleteShot } from '../lib/store.js';

const $ = (sel) => document.querySelector(sel);
const params = new URLSearchParams(location.search);
const id = params.get('id');

let shot = null;
let objectUrl = null;

function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.remove('show'), 1800);
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

const MODE_LABEL = {
  viewport: 'Visible area',
  fullpage: 'Full page',
  area: 'Selected area',
  element: 'Element',
  video: 'Recording'
};

function formatClock(seconds) {
  const s = Math.max(0, Math.round(seconds || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// MediaRecorder output carries no duration header, so the controls show ∞
// until the browser has scanned the file. Seeking far past the end forces
// that scan; then rewind to the start.
function fixDuration(video) {
  video.addEventListener('loadedmetadata', () => {
    if (Number.isFinite(video.duration)) return;
    video.addEventListener('timeupdate', () => { video.currentTime = 0; }, { once: true });
    video.currentTime = 1e101;
  }, { once: true });
}

async function download() {
  try {
    await chrome.downloads.download({ url: objectUrl, filename: shot.filename, saveAs: false });
    toast(`Saved ${shot.filename}`);
  } catch (err) {
    toast(`Download failed: ${err.message}`);
  }
}

async function copyImage() {
  if (shot.mode === 'video') {
    toast('The clipboard only takes images — use Download for video.');
    return;
  }
  try {
    // Chrome's clipboard only accepts PNG, so re-encode other formats.
    let blob = shot.blob;
    if (blob.type !== 'image/png') {
      const bitmap = await createImageBitmap(blob);
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0);
      blob = await canvas.convertToBlob({ type: 'image/png' });
    }
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    toast('Copied to clipboard');
  } catch (err) {
    toast(`Copy failed: ${err.message}`);
  }
}

async function load() {
  if (!id) {
    $('#message').textContent = 'No capture id in the URL.';
    return;
  }
  shot = await getShot(id);
  if (!shot) {
    $('#message').textContent = 'That capture is no longer available (only the 12 most recent are kept).';
    document.querySelectorAll('.actions button').forEach((b) => (b.disabled = true));
    return;
  }

  objectUrl = URL.createObjectURL(shot.blob);
  const isVideo = shot.mode === 'video';
  if (isVideo) {
    const video = $('#clip');
    fixDuration(video);
    video.src = objectUrl;
    video.hidden = false;
    $('#shot').hidden = true;
    // Neither the clipboard nor the zoom toggle apply to a video.
    $('#copy').hidden = true;
    $('#zoom').hidden = true;
  } else {
    $('#shot').src = objectUrl;
  }
  document.title = shot.filename;
  $('#title').textContent = shot.title || shot.url || 'Screenshot';
  $('#info').textContent = [
    MODE_LABEL[shot.mode] || shot.mode,
    `${shot.width} × ${shot.height} px`,
    shot.format.toUpperCase(),
    isVideo && `${shot.fps} fps`,
    isVideo && formatClock(shot.duration),
    formatBytes(shot.size),
    new Date(shot.createdAt).toLocaleString()
  ].filter(Boolean).join(' · ');

  if (params.get('auto') === 'download') download();
}

$('#download').addEventListener('click', download);
$('#copy').addEventListener('click', copyImage);
$('#open').addEventListener('click', () => window.open(objectUrl, '_blank'));

$('#zoom').addEventListener('click', () => {
  const img = $('#shot');
  const actual = img.classList.toggle('actual');
  $('#zoom').textContent = actual ? '100%' : 'Fit';
});

$('#delete').addEventListener('click', async () => {
  await deleteShot(id);
  toast('Deleted');
  setTimeout(() => window.close(), 500);
});

document.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey)) return;
  if (e.key === 's') { e.preventDefault(); download(); }
  if (e.key === 'c' && !window.getSelection().toString()) { e.preventDefault(); copyImage(); }
});

window.addEventListener('unload', () => objectUrl && URL.revokeObjectURL(objectUrl));

load();
