import { memoryStore, type Store } from "./offline";

/**
 * The same store, kept where a closed tab cannot lose it.
 *
 * IndexedDB rather than localStorage for one reason that matters: localStorage
 * is synchronous and blocks the thread, and a till that stutters while somebody
 * is tapping is a till that gets tapped twice.
 *
 * A browser that refuses it — private browsing in some versions, storage turned
 * off, a quota already full — falls back to memory rather than throwing. That
 * terminal loses its queue if the tab closes, which is worse than keeping it and
 * far better than a till that will not start.
 */
const NAME = "sentrello-till";
const SHELF = "held";

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(SHELF);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function ask<T>(
  database: IDBDatabase,
  mode: IDBTransactionMode,
  work: (shelf: IDBObjectStore) => IDBRequest,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(SHELF, mode);
    const request = work(transaction.objectStore(SHELF));
    request.onsuccess = () => resolve(request.result as T);
    request.onerror = () => reject(request.error);
  });
}

export function browserStore(): Store {
  if (typeof indexedDB === "undefined") return memoryStore();

  let database: Promise<IDBDatabase> | null = null;
  const open = () => {
    database ??= openDatabase();
    return database;
  };

  const fallback = memoryStore();
  return {
    async get<T>(key: string) {
      try {
        const value = await ask<T | undefined>(await open(), "readonly", (s) =>
          s.get(key),
        );
        return value ?? null;
      } catch {
        return fallback.get<T>(key);
      }
    },
    async set(key: string, value: unknown) {
      try {
        await ask(await open(), "readwrite", (s) => s.put(value, key));
      } catch {
        await fallback.set(key, value);
      }
    },
  };
}
