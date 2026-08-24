import type { LocationInput } from "../types";

const DATABASE_NAME = "sailcheck-location-queue";
const DATABASE_VERSION = 1;
const STORE_NAME = "points";
export const MAX_QUEUED_LOCATION_AGE_MS = 24 * 60 * 60_000;

export interface QueuedLocation {
  id: string;
  sessionId: string;
  location: LocationInput;
  queuedAt: string;
}

export function shouldRetainQueuedLocation(
  point: QueuedLocation,
  activeSessionId: string | null | undefined,
  nowMs = Date.now(),
): boolean {
  const queuedAt = Date.parse(point.queuedAt);
  if (
    !Number.isFinite(queuedAt) ||
    queuedAt > nowMs ||
    nowMs - queuedAt >= MAX_QUEUED_LOCATION_AGE_MS
  ) {
    return false;
  }
  if (activeSessionId === undefined) return true;
  return activeSessionId !== null && point.sessionId === activeSessionId;
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        const store = request.result.createObjectStore(STORE_NAME, { keyPath: "id" });
        store.createIndex("sessionId", "sessionId", { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open location queue."));
  });
}

async function transaction<T>(
  mode: IDBTransactionMode,
  run: (
    store: IDBObjectStore,
    resolve: (value: T) => void,
    reject: (error: unknown) => void,
  ) => void,
): Promise<T> {
  const database = await openDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = database.transaction(STORE_NAME, mode);
      const store = tx.objectStore(STORE_NAME);
      run(store, resolve, reject);
      tx.onerror = () => reject(tx.error ?? new Error("Location queue transaction failed."));
    });
  } finally {
    database.close();
  }
}

export async function queueLocation(point: QueuedLocation): Promise<void> {
  await transaction<void>("readwrite", (store, resolve, reject) => {
    const request = store.put(point);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

export async function queuedLocations(sessionId: string): Promise<QueuedLocation[]> {
  return transaction<QueuedLocation[]>("readonly", (store, resolve, reject) => {
    const request = store.index("sessionId").getAll(sessionId);
    request.onsuccess = () => resolve(request.result as QueuedLocation[]);
    request.onerror = () => reject(request.error);
  });
}

export async function removeQueuedLocation(id: string): Promise<void> {
  await transaction<void>("readwrite", (store, resolve, reject) => {
    const request = store.delete(id);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

export async function clearQueuedLocations(sessionId: string): Promise<void> {
  await transaction<void>("readwrite", (store, resolve, reject) => {
    const request = store.index("sessionId").openCursor(IDBKeyRange.only(sessionId));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve();
        return;
      }
      cursor.delete();
      cursor.continue();
    };
    request.onerror = () => reject(request.error);
  });
}

export async function pruneQueuedLocations(
  activeSessionId: string | null | undefined,
  nowMs = Date.now(),
): Promise<void> {
  await transaction<void>("readwrite", (store, resolve, reject) => {
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve();
        return;
      }
      if (!shouldRetainQueuedLocation(cursor.value as QueuedLocation, activeSessionId, nowMs)) {
        cursor.delete();
      }
      cursor.continue();
    };
    request.onerror = () => reject(request.error);
  });
}
