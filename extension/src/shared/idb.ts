// IndexedDB `hormuz` (DESIGN.md section 13): large data that does not belong
// in chrome.storage. `listUnits` holds compile units (the user's filters,
// updated bundled lists, subscriptions); `listText` holds downloaded list files.

const DB_NAME = 'hormuz';
const DB_VERSION = 1;
export type Store = 'listUnits' | 'listText';
const STORES: Store[] = ['listUnits', 'listText'];

// Rebuildable cache: one connection per context.
let opened: Promise<IDBDatabase> | undefined;

function open(): Promise<IDBDatabase> {
  opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      for (const s of STORES) if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s);
    };
    req.onsuccess = () => {
      req.result.onclose = () => (opened = undefined);
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
  }).catch((e: unknown) => {
    opened = undefined;
    throw e;
  });
  return opened;
}

function run<T>(store: Store, mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  return open().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(store, mode);
        const req = op(tx.objectStore(store));
        tx.oncomplete = () => resolve(req.result as T);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      }),
  );
}

export function idbGet<T>(store: Store, key: string): Promise<T | undefined> {
  return run<T | undefined>(store, 'readonly', (s) => s.get(key));
}

export function idbPut(store: Store, key: string, value: unknown): Promise<void> {
  return run<unknown>(store, 'readwrite', (s) => s.put(value, key)).then(() => undefined);
}

export function idbDelete(store: Store, key: string): Promise<void> {
  return run<unknown>(store, 'readwrite', (s) => s.delete(key)).then(() => undefined);
}

export function idbKeys(store: Store): Promise<string[]> {
  return run<IDBValidKey[]>(store, 'readonly', (s) => s.getAllKeys()).then((ks) => ks.map(String));
}
