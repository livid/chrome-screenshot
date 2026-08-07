// Tiny IndexedDB wrapper used to hand captured images from the service worker
// to the viewer tab. Blobs are kept out of chrome.storage on purpose: session
// storage has a 10 MB quota and full-page PNGs blow through it easily.

const DB_NAME = 'screenshot-studio';
const STORE = 'shots';
const KEEP = 12;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'id' }).createIndex('createdAt', 'createdAt');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx(db, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const store = t.objectStore(STORE);
    let out;
    try {
      out = fn(store);
    } catch (err) {
      reject(err);
      return;
    }
    // A request whose record is missing has `result === undefined`; resolve that
    // as undefined rather than handing back the IDBRequest itself.
    t.oncomplete = () => resolve(out instanceof IDBRequest ? out.result : out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export async function putShot(shot) {
  const db = await openDb();
  await tx(db, 'readwrite', (store) => store.put(shot));
  await prune(db);
  db.close();
  return shot.id;
}

export async function getShot(id) {
  const db = await openDb();
  const shot = await tx(db, 'readonly', (store) => store.get(id));
  db.close();
  return shot;
}

export async function listShots() {
  const db = await openDb();
  const all = await tx(db, 'readonly', (store) => store.getAll());
  db.close();
  return (all || []).sort((a, b) => b.createdAt - a.createdAt);
}

export async function deleteShot(id) {
  const db = await openDb();
  await tx(db, 'readwrite', (store) => store.delete(id));
  db.close();
}

// Keep only the most recent KEEP captures so the profile does not grow forever.
async function prune(db) {
  const all = await tx(db, 'readonly', (store) => store.getAll());
  const rows = (all || []).sort((a, b) => b.createdAt - a.createdAt);
  const stale = rows.slice(KEEP);
  if (!stale.length) return;
  await tx(db, 'readwrite', (store) => {
    stale.forEach((row) => store.delete(row.id));
  });
}
