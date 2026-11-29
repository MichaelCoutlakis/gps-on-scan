// Tiny IndexedDB wrapper. IndexedDB is the browser's on-device database; it can store
// Blobs (the map photos) directly, and survives restarts and going offline.
//
// One record per map:
//   { id, name, created, image: Blob, width, height, thumb: Blob, points: [...], model }

const DB_NAME = 'gps-on-scan';
const STORE = 'maps';

let dbPromise;

function openDb() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function run(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export const getAllMaps = () => run('readonly', (s) => s.getAll());
export const getMap = (id) => run('readonly', (s) => s.get(id));
export const putMap = (map) => run('readwrite', (s) => s.put(map));
export const deleteMap = (id) => run('readwrite', (s) => s.delete(id));
