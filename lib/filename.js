// Download name for a capture: "<page-title-slug>-<mode>-<timestamp>.<ext>".
// Shared by the service worker (screenshots) and the offscreen recorder (video).
export function filenameFor(meta) {
  const stamp = new Date(meta.createdAt).toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const slug = (meta.title || 'screenshot')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'screenshot';
  const ext = meta.format === 'jpeg' ? 'jpg' : meta.format;
  return `${slug}-${meta.mode}-${stamp}.${ext}`;
}
