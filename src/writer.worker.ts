// Writes recording data to the browser's private disk storage (OPFS).
// Sync access handles write in place, so everything flushed so far survives a
// tab or browser crash. createWritable() would only commit when closed.

type SyncHandle = {
  write(data: BufferSource, opts?: { at?: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
};

export type WriterRequest =
  | { op: 'open'; id: number; dir: string; file: string }
  | { op: 'chunk'; id: number; key: string; blob: Blob }
  | { op: 'close'; id: number; key: string }
  | { op: 'text'; id: number; dir: string; file: string; text: string };

const open = new Map<string, { handle: SyncHandle; pos: number }>();
const scope = self as unknown as {
  onmessage: ((e: MessageEvent<WriterRequest>) => void) | null;
  postMessage(msg: unknown): void;
};

async function openHandle(dir: string, file: string): Promise<SyncHandle> {
  const root = await navigator.storage.getDirectory();
  const recordings = await root.getDirectoryHandle('recordings', { create: true });
  const folder = await recordings.getDirectoryHandle(dir, { create: true });
  const fh = await folder.getFileHandle(file, { create: true });
  return (fh as unknown as { createSyncAccessHandle(): Promise<SyncHandle> }).createSyncAccessHandle();
}

function writeAll(handle: SyncHandle, data: Uint8Array<ArrayBuffer>, at: number) {
  let done = 0;
  while (done < data.byteLength) {
    const n = handle.write(data.subarray(done), { at: at + done });
    if (n <= 0) throw new Error('The disk is full');
    done += n;
  }
}

async function handle(msg: WriterRequest) {
  switch (msg.op) {
    case 'open': {
      const h = await openHandle(msg.dir, msg.file);
      h.truncate(0);
      open.set(`${msg.dir}/${msg.file}`, { handle: h, pos: 0 });
      return;
    }
    case 'chunk': {
      const entry = open.get(msg.key);
      if (!entry) throw new Error('Recording file is not open');
      const data = new Uint8Array(await msg.blob.arrayBuffer());
      writeAll(entry.handle, data, entry.pos);
      entry.pos += data.byteLength;
      entry.handle.flush();
      return;
    }
    case 'close': {
      const entry = open.get(msg.key);
      open.delete(msg.key);
      entry?.handle.close();
      return;
    }
    case 'text': {
      const h = await openHandle(msg.dir, msg.file);
      try {
        const data = new TextEncoder().encode(msg.text);
        writeAll(h, data, 0);
        h.truncate(data.byteLength);
        h.flush();
      } finally {
        h.close();
      }
    }
  }
}

// One queue keeps chunks in the order they were recorded.
let queue = Promise.resolve();
scope.onmessage = (e) => {
  const msg = e.data;
  queue = queue.then(async () => {
    try {
      await handle(msg);
      scope.postMessage({ id: msg.id });
    } catch (err) {
      scope.postMessage({ id: msg.id, error: err instanceof Error ? err.message : String(err) });
    }
  });
};
