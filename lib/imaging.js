// Image composition helpers. These run inside the MV3 service worker, which has
// OffscreenCanvas + createImageBitmap available (no offscreen document needed).

// Chrome refuses to allocate canvases beyond ~16384 px per side / 2^28 px total.
const MAX_SIDE = 16384;
const MAX_AREA = 16384 * 16384;

export async function dataUrlToBitmap(dataUrl) {
  const res = await fetch(dataUrl);
  const blob = await res.blob();
  return createImageBitmap(blob);
}

// Largest factor <= wanted that keeps width x height inside Chrome's canvas limits.
export function fitScale(width, height, wanted = 1) {
  let scale = wanted;
  const side = Math.max(width, height) * scale;
  if (side > MAX_SIDE) scale *= MAX_SIDE / side;
  const area = width * scale * height * scale;
  if (area > MAX_AREA) scale *= Math.sqrt(MAX_AREA / area);
  return scale;
}

/**
 * Stitch scrolled tiles into one image.
 * @param tiles [{ bitmap, x, y, cssWidth, cssHeight }] tile scroll offsets in CSS px
 * @param size  { width, height } output region size in CSS pixels
 * @param opts  { dpr, scale, origin, format, quality, background }
 *              origin is the region's top-left in page coordinates (CSS px).
 */
export async function stitchTiles(tiles, size, opts) {
  const { dpr = 1, scale = 1, format = 'png', quality = 0.92 } = opts;
  const origin = opts.origin || { x: 0, y: 0 };
  const px = dpr * scale;
  const canvas = new OffscreenCanvas(Math.round(size.width * px), Math.round(size.height * px));
  const ctx = canvas.getContext('2d', { alpha: format === 'png' });
  if (format !== 'png') {
    ctx.fillStyle = opts.background || '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  for (const tile of tiles) {
    const w = Math.min(tile.bitmap.width, Math.round(tile.cssWidth * dpr));
    const h = Math.min(tile.bitmap.height, Math.round(tile.cssHeight * dpr));
    ctx.drawImage(
      tile.bitmap,
      0, 0, w, h,
      Math.round((tile.x - origin.x) * px), Math.round((tile.y - origin.y) * px),
      Math.round(w * scale), Math.round(h * scale)
    );
    tile.bitmap.close();
  }
  return canvasToBlob(canvas, format, quality);
}

/** Crop a rect (CSS px, page coordinates) out of a single bitmap. */
export async function cropBitmap(bitmap, rect, opts) {
  const { dpr = 1, scale = 1, format = 'png', quality = 0.92 } = opts;
  const sx = Math.max(0, Math.round(rect.x * dpr));
  const sy = Math.max(0, Math.round(rect.y * dpr));
  const sw = Math.max(1, Math.min(Math.round(rect.width * dpr), bitmap.width - sx));
  const sh = Math.max(1, Math.min(Math.round(rect.height * dpr), bitmap.height - sy));
  const canvas = new OffscreenCanvas(Math.round(sw * scale), Math.round(sh * scale));
  const ctx = canvas.getContext('2d', { alpha: format === 'png' });
  if (format !== 'png') {
    ctx.fillStyle = opts.background || '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvasToBlob(canvas, format, quality);
}

export async function canvasToBlob(canvas, format, quality) {
  const type = format === 'jpeg' ? 'image/jpeg' : format === 'webp' ? 'image/webp' : 'image/png';
  const blob = await canvas.convertToBlob(
    type === 'image/png' ? { type } : { type, quality }
  );
  return { blob, width: canvas.width, height: canvas.height };
}
