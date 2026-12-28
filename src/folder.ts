// Remembers the folder MP4s are saved to. Handles can only be kept in IndexedDB.

type Handle = FileSystemDirectoryHandle & {
  queryPermission(o: { mode: 'readwrite' }): Promise<PermissionState>;
  requestPermission(o: { mode: 'readwrite' }): Promise<PermissionState>;
};
type Picker = (o: object) => Promise<Handle>;
const picker = () => (window as unknown as { showDirectoryPicker?: Picker }).showDirectoryPicker;

export const canPickFolder = () => !!picker();

function store<T>(mode: IDBTransactionMode, use: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('settings', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('handles');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('handles', mode);
      const req = use(tx.objectStore('handles'));
      tx.oncomplete = () => {
        db.close();
        resolve(req.result);
      };
      tx.onerror = tx.onabort = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}

export const currentFolder = async (): Promise<Handle | null> =>
  canPickFolder() ? ((await store<Handle | undefined>('readonly', (s) => s.get('output'))) ?? null) : null;

/** Call from a click. Returns null if the user cancels. */
export async function pickFolder(): Promise<Handle | null> {
  try {
    const handle = await picker()!({ id: 'recordings', mode: 'readwrite', startIn: 'videos' });
    await store('readwrite', (s) => s.put(handle, 'output'));
    return handle;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return null;
    throw err;
  }
}

/** `ask` may show the browser's permission prompt, so only pass it from a click. */
export async function hasAccess(handle: Handle, ask: boolean): Promise<boolean> {
  if ((await handle.queryPermission({ mode: 'readwrite' })) === 'granted') return true;
  if (!ask) return false;
  return (await handle.requestPermission({ mode: 'readwrite' }).catch(() => 'denied')) === 'granted';
}
