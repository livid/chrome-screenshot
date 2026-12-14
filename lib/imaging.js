// Image composition helpers. These run inside the MV3 service worker, which has
// OffscreenCanvas + createImageBitmap available (no offscreen document needed).

// Chrome refuses to allocate canvases beyond ~16384 px per side / 2^28 px total.
const MAX_SIDE = 16384;
const MAX_AREA = 16384 * 16384;

export async function dataUrlToBuffer(dataUrl) {
  const res = await fetch(dataUrl);
  return res.arrayBuffer();
}

export async function dataUrlToBlob(dataUrl) {
  const res = await fetch(dataUrl);
  return res.blob();
}

export async function dataUrlToBitmap(dataUrl) {
  return createImageBitmap(await dataUrlToBlob(dataUrl));
}

// Parse PNG IHDR width/height directly from the first 24 bytes so a lossless
// full-viewport capture can skip decoding and re-encoding when no crop/scale is needed.
export async function readPngSize(blob) {
  if (!blob || blob.size < 24) return null;
  const view = new DataView(await blob.slice(0, 24).arrayBuffer());
  if (view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a) return null;
  if (view.getUint32(12) !== 0x49484452) return null; // 'IHDR'
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

// Largest factor <= wanted that keeps width x height inside Chrome's canvas limits.
export function fitScale(width, height, wanted = 1) {
  if (width <= 0 || height <= 0) return wanted;
  let scale = wanted;
  const side = Math.max(width, height) * scale;
  if (side > MAX_SIDE) scale *= MAX_SIDE / side;
  const area = width * scale * height * scale;
  if (area > MAX_AREA) scale *= Math.sqrt(MAX_AREA / area);
  return scale;
}

/**
 * Streaming tile stitcher: draws each tile as it arrives and closes its
 * ImageBitmap immediately so peak memory stays O(1) in tile count.
 * @param size { width, height } output region size in CSS pixels
 * @param opts { dpr, scale, origin, format, quality, background }
 */
export function createStitcher(size, opts) {
  const { dpr = 1, scale = 1, format = 'png', quality = 0.92 } = opts;
  const origin = opts.origin || { x: 0, y: 0 };
  const px = dpr * scale;
  const width = Math.max(1, Math.min(MAX_SIDE, Math.round(size.width * px)));
  const height = Math.max(1, Math.min(MAX_SIDE, Math.round(size.height * px)));
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { alpha: format === 'png' });
  if (format !== 'png') {
    ctx.fillStyle = opts.background || '#ffffff';
    ctx.fillRect(0, 0, width, height);
  }
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    canvas.width = 0;
    canvas.height = 0;
  };
  return {
    draw(tile) {
      try {
        const w = Math.max(1, Math.min(tile.bitmap.width, Math.round(tile.cssWidth * dpr)));
        const h = Math.max(1, Math.min(tile.bitmap.height, Math.round(tile.cssHeight * dpr)));
        const dw = Math.max(1, Math.round(w * scale));
        const dh = Math.max(1, Math.round(h * scale));
        ctx.drawImage(
          tile.bitmap,
          0, 0, w, h,
          Math.round((tile.x - origin.x) * px), Math.round((tile.y - origin.y) * px),
          dw, dh
        );
      } finally {
        tile.bitmap.close();
      }
    },
    async finish() {
      try {
        return await canvasToBlob(canvas, format, quality);
      } finally {
        dispose();
      }
    },
    dispose
  };
}

/**
 * Stitch an array of tiles into one image. Always closes every bitmap.
 */
export async function stitchTiles(tiles, size, opts) {
  let i = 0;
  let stitcher = null;
  try {
    stitcher = createStitcher(size, opts);
    for (; i < tiles.length; i++) stitcher.draw(tiles[i]);
    return await stitcher.finish();
  } finally {
    if (stitcher) stitcher.dispose();
    for (; i < tiles.length; i++) tiles[i].bitmap.close();
  }
}

/** Crop a rect (CSS px, viewport coordinates) out of a single bitmap. */
export async function cropBitmap(bitmap, rect, opts) {
  let canvas = null;
  try {
    const { dpr = 1, scale = 1, format = 'png', quality = 0.92 } = opts;
    const sx = Math.max(0, Math.min(bitmap.width - 1, Math.round(rect.x * dpr)));
    const sy = Math.max(0, Math.min(bitmap.height - 1, Math.round(rect.y * dpr)));
    const sw = Math.max(1, Math.min(Math.round(rect.width * dpr), bitmap.width - sx));
    const sh = Math.max(1, Math.min(Math.round(rect.height * dpr), bitmap.height - sy));
    const effScale = fitScale(sw, sh, scale);
    const width = Math.max(1, Math.min(MAX_SIDE, Math.round(sw * effScale)));
    const height = Math.max(1, Math.min(MAX_SIDE, Math.round(sh * effScale)));
    canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d', { alpha: format === 'png' });
    if (format !== 'png') {
      ctx.fillStyle = opts.background || '#ffffff';
      ctx.fillRect(0, 0, width, height);
    }
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, width, height);
    return await canvasToBlob(canvas, format, quality);
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    bitmap.close();
  }
}

export async function canvasToBlob(canvas, format, quality) {
  const type = format === 'jpeg' ? 'image/jpeg' : format === 'webp' ? 'image/webp' : 'image/png';
  const blob = await canvas.convertToBlob(
    type === 'image/png' ? { type } : { type, quality }
  );
  return { blob, width: canvas.width, height: canvas.height };
}
