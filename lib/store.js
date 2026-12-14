// Tiny IndexedDB wrapper used to hand captured images and videos from the
// service worker / offscreen recorder to the viewer tab. Metadata is stored
// separately from binary Blobs and video chunks so listing recent captures and
// pruning never deserialize multi-megabyte payloads.

const DB_NAME = 'screenshot-studio';
const DB_VERSION = 2;
const LEGACY_STORE = 'shots';
const META_STORE = 'meta';
const BLOB_STORE = 'blobs';
const CHUNK_STORE = 'chunks';
const KEEP = 12;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024; // 1 GiB rolling cap across retained captures

function chunkRange(shotId) {
  return IDBKeyRange.bound([shotId, 0], [shotId, Number.MAX_SAFE_INTEGER]);
}

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE, { keyPath: 'id' }).createIndex('createdAt', 'createdAt');
      }
      if (!db.objectStoreNames.contains(BLOB_STORE)) {
        db.createObjectStore(BLOB_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(CHUNK_STORE)) {
        db.createObjectStore(CHUNK_STORE, { keyPath: ['shotId', 'seq'] });
      }
      // Migrate v1 records (where metadata and Blob lived in one object store).
      if (db.objectStoreNames.contains(LEGACY_STORE)) {
        const legacy = req.transaction.objectStore(LEGACY_STORE);
        const metaStore = req.transaction.objectStore(META_STORE);
        const blobStore = req.transaction.objectStore(BLOB_STORE);
        const cursorReq = legacy.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) {
            db.deleteObjectStore(LEGACY_STORE);
            return;
          }
          const { blob, ...meta } = cursor.value;
          metaStore.put(meta);
          if (blob) blobStore.put({ id: meta.id, blob });
          cursor.continue();
        };
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // Release this connection immediately if another context upgrades the DB.
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('Storage is busy in another tab — please retry.'));
  });
}

function tx(db, storeNames, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(storeNames, mode);
    const stores = Array.isArray(storeNames)
      ? Object.fromEntries(storeNames.map((n) => [n, t.objectStore(n)]))
      : t.objectStore(storeNames);
    let out;
    try {
      out = fn(stores, t);
    } catch (err) {
      try { t.abort(); } catch {}
      reject(err);
      return;
    }
    // A request whose record is missing has `result === undefined`; resolve that
    // as undefined rather than handing back the IDBRequest itself.
    t.oncomplete = () => resolve(out instanceof IDBRequest ? out.result : out);
    t.onerror = () => reject(t.error || new Error('IndexedDB transaction failed'));
    t.onabort = () => reject(t.error || new Error('IndexedDB transaction aborted'));
  });
}

async function withDb(fn) {
  const db = await openDb();
  try {
    return await fn(db);
  } finally {
    db.close();
  }
}

// Evict oldest captures before writing a new one so near-quota writes succeed
// and the profile stays bounded by both item count (KEEP) and total bytes.
// Runs in a single readwrite transaction so concurrent writers cannot interleave.
function pruneForIncoming(db, { incomingBytes = 0, excludeId = null } = {}) {
  return new Promise((resolve, reject) => {
    const t = db.transaction([META_STORE, BLOB_STORE, CHUNK_STORE], 'readwrite');
    const metaStore = t.objectStore(META_STORE);
    const blobStore = t.objectStore(BLOB_STORE);
    const chunkStore = t.objectStore(CHUNK_STORE);
    const req = metaStore.getAll();
    req.onsuccess = () => {
      const existing = (req.result || [])
        .filter((row) => row.id !== excludeId)
        .sort((a, b) => b.createdAt - a.createdAt);
      let runningBytes = Math.max(0, incomingBytes);
      let kept = 0;
      for (const row of existing) {
        const rowBytes = Number.isFinite(row.size) ? row.size : 0;
        if (kept >= KEEP - 1 || runningBytes + rowBytes > MAX_TOTAL_BYTES) {
          metaStore.delete(row.id);
          blobStore.delete(row.id);
          chunkStore.delete(chunkRange(row.id));
        } else {
          kept++;
          runningBytes += rowBytes;
        }
      }
    };
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error || new Error('IndexedDB transaction failed'));
    t.onabort = () => reject(t.error || new Error('IndexedDB transaction aborted'));
  });
}

// Sweep any chunks left behind by a crashed/killed recording that never wrote
// a meta entry, excluding any currently active recording ids.
export function pruneOrphanedChunks(activeIds = []) {
  const keepSet = new Set(activeIds.filter((id) => typeof id === 'string' && id));
  return withDb((db) =>
    new Promise((resolve, reject) => {
      const t = db.transaction([META_STORE, CHUNK_STORE], 'readwrite');
      const metaStore = t.objectStore(META_STORE);
      const chunkStore = t.objectStore(CHUNK_STORE);
      const metaKeysReq = metaStore.getAllKeys();
      metaKeysReq.onsuccess = () => {
        for (const id of metaKeysReq.result || []) keepSet.add(id);
        const chunkKeysReq = chunkStore.getAllKeys();
        chunkKeysReq.onsuccess = () => {
          const orphanIds = new Set();
          for (const key of chunkKeysReq.result || []) {
            if (Array.isArray(key) && typeof key[0] === 'string' && !keepSet.has(key[0])) {
              orphanIds.add(key[0]);
            }
          }
          for (const id of orphanIds) chunkStore.delete(chunkRange(id));
        };
      };
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error || new Error('IndexedDB transaction failed'));
      t.onabort = () => reject(t.error || new Error('IndexedDB transaction aborted'));
    })
  );
}

export function putShot(shot) {
  const { blob, ...meta } = shot;
  return withDb(async (db) => {
    await pruneForIncoming(db, { incomingBytes: meta.size || (blob ? blob.size : 0), excludeId: meta.id });
    await tx(db, [META_STORE, BLOB_STORE, CHUNK_STORE], 'readwrite', (stores) => {
      stores[META_STORE].put(meta);
      if (blob) stores[BLOB_STORE].put({ id: meta.id, blob });
      stores[CHUNK_STORE].delete(chunkRange(meta.id));
    });
    return meta.id;
  });
}

export function appendChunk(shotId, seq, chunk) {
  return withDb((db) =>
    tx(db, CHUNK_STORE, 'readwrite', (store) => store.put({ shotId, seq, chunk }))
  );
}

export function finalizeChunkedShot(meta) {
  return withDb(async (db) => {
    await pruneForIncoming(db, { incomingBytes: meta.size || 0, excludeId: meta.id });
    await tx(db, META_STORE, 'readwrite', (store) => store.put(meta));
    return meta.id;
  });
}

export function deleteChunks(shotId) {
  if (typeof shotId !== 'string' || !shotId) return Promise.resolve();
  return withDb((db) =>
    tx(db, CHUNK_STORE, 'readwrite', (store) => store.delete(chunkRange(shotId)))
  );
}

export function getShot(id) {
  if (typeof id !== 'string' || !id) return Promise.resolve(undefined);
  return withDb((db) =>
    new Promise((resolve, reject) => {
      const t = db.transaction([META_STORE, BLOB_STORE, CHUNK_STORE], 'readonly');
      const metaStore = t.objectStore(META_STORE);
      const blobStore = t.objectStore(BLOB_STORE);
      const chunkStore = t.objectStore(CHUNK_STORE);
      let result;
      const metaReq = metaStore.get(id);
      metaReq.onsuccess = () => {
        const meta = metaReq.result;
        if (!meta) return;
        const blobReq = blobStore.get(id);
        blobReq.onsuccess = () => {
          const blobRow = blobReq.result;
          if (blobRow && blobRow.blob) {
            result = { ...meta, blob: blobRow.blob };
            return;
          }
          const chunksReq = chunkStore.getAll(chunkRange(id));
          chunksReq.onsuccess = () => {
            const chunkRows = chunksReq.result;
            if (!chunkRows || !chunkRows.length) return;
            const mimeType = meta.mimeType || (meta.format === 'mp4' ? 'video/mp4' : 'video/webm');
            result = { ...meta, blob: new Blob(chunkRows.map((r) => r.chunk), { type: mimeType }) };
          };
        };
      };
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error || new Error('IndexedDB transaction failed'));
      t.onabort = () => reject(t.error || new Error('IndexedDB transaction aborted'));
    })
  );
}

export function listShots() {
  return withDb(async (db) => {
    const all = await tx(db, META_STORE, 'readonly', (store) => store.getAll());
    return (all || []).sort((a, b) => b.createdAt - a.createdAt);
  });
}

export function deleteShot(id) {
  if (typeof id !== 'string' || !id) return Promise.resolve();
  return withDb((db) =>
    tx(db, [META_STORE, BLOB_STORE, CHUNK_STORE], 'readwrite', (stores) => {
      stores[META_STORE].delete(id);
      stores[BLOB_STORE].delete(id);
      stores[CHUNK_STORE].delete(chunkRange(id));
    })
  );
}
