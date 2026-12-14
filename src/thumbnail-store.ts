import { createHash } from 'node:crypto';

// Chromium keeps IndexedDB in Obsidian's local profile. Fixed slots bound each
// vault's cached JPEG payload to 256 MiB without periodically scanning the store.
const databases = new Map<string, Promise<IDBDatabase>>();

function database(vault: string): Promise<IDBDatabase> {
  const name = 'coherence-photo-thumbnails-' + createHash('sha256').update(vault).digest('hex');
  let db = databases.get(name);
  if (!db) {
    db = new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open(name, 1);
      open.onupgradeneeded = () => open.result.createObjectStore('images');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const connection = open.result;
        connection.onversionchange = () => { connection.close(); databases.delete(name); };
        resolve(connection);
      };
    });
    databases.set(name, db);
    void db.catch(() => databases.delete(name));
  }
  return db;
}

export function thumbnailKey(path: string, revision: string, recipe: string): string {
  return createHash('sha256').update(JSON.stringify([path, revision, recipe])).digest('hex');
}

function slot(key: string): number { return parseInt(key.slice(0, 8), 16) % 2048; }

export async function cachedThumbnail(vault: string, key: string): Promise<Blob | undefined> {
  try {
    const db = await database(vault);
    return await new Promise<Blob | undefined>((resolve, reject) => {
      const read = db.transaction('images').objectStore('images').get(slot(key));
      read.onsuccess = () => resolve(read.result?.key === key ? read.result.blob : undefined);
      read.onerror = () => reject(read.error);
    });
  } catch { return undefined; }
}

async function modify(vault: string, action: (store: IDBObjectStore) => void): Promise<void> {
  const db = await database(vault);
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('images', 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    action(tx.objectStore('images'));
  });
}

export async function storeThumbnail(vault: string, key: string, blob: Blob): Promise<void> {
  if (blob.size <= 128 * 1024) await modify(vault, store => store.put({key, blob}, slot(key)));
}

export function clearStoredThumbnails(vault: string): Promise<void> {
  return modify(vault, store => store.clear());
}
