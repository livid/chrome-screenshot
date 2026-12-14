// Download name for a capture: "<page-title-slug>-<mode>-<timestamp>.<ext>".
// Shared by the service worker (screenshots) and the offscreen recorder (video).
const VALID_MODES = new Set(['viewport', 'fullpage', 'area', 'element', 'video']);
const FORMAT_EXT = { png: 'png', jpeg: 'jpg', webp: 'webp', mp4: 'mp4', webm: 'webm' };

export function filenameFor(meta) {
  const created = Number.isFinite(meta.createdAt) ? meta.createdAt : Date.now();
  const stamp = new Date(created).toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const slug = String(meta.title || 'screenshot')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'screenshot';
  const mode = VALID_MODES.has(meta.mode) ? meta.mode : 'capture';
  const ext = FORMAT_EXT[meta.format] || 'png';
  return `${slug}-${mode}-${stamp}.${ext}`;
}
