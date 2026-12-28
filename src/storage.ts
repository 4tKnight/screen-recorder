import WriterWorker from './writer.worker?worker';
import type { WriterRequest } from './writer.worker';
import type { Edit, Resolution } from './compose';
import type { SavedFile } from './export.worker';

export interface TrackFile {
  file: string;
  mimeType: string;
}

export interface RecordingMeta {
  id: string;
  title: string;
  createdAt: number;
  /** 'recording' on disk with no live lock means the tab closed or crashed. */
  status: 'recording' | 'done';
  durationMs: number | null;
  screen: TrackFile;
  camera: TrackFile | null;
  /** Camera start minus screen start. Camera time = screen time - this. */
  cameraOffsetMs: number;
  notes: string[];
  /** Missing on early recordings, which were 1080p. */
  resolution?: Resolution;
  edit?: Edit;
  /** The latest MP4. A null folder means it went to Downloads. */
  saved?: SavedFile & { folder: string | null; edit: Edit };
}

export interface RecordingEntry {
  meta: RecordingMeta;
  bytes: number;
  interrupted: boolean;
}

type Payload = WriterRequest extends infer R ? (R extends { id: number } ? Omit<R, 'id'> : never) : never;

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, { resolve: () => void; reject: (e: Error) => void }>();

function call(msg: Payload): Promise<void> {
  if (!worker) {
    worker = new WriterWorker();
    worker.onmessage = (e: MessageEvent<{ id: number; error?: string }>) => {
      const p = pending.get(e.data.id);
      pending.delete(e.data.id);
      if (e.data.error) p?.reject(new Error(e.data.error));
      else p?.resolve();
    };
    worker.onerror = () => {
      for (const p of pending.values()) p.reject(new Error('The file writer stopped working'));
      pending.clear();
      worker?.terminate();
      worker = null;
    };
  }
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker!.postMessage({ ...msg, id });
  });
}

export const openFile = (dir: string, file: string) => call({ op: 'open', dir, file });
export const appendChunk = (dir: string, file: string, blob: Blob) =>
  call({ op: 'chunk', key: `${dir}/${file}`, blob });
export const closeFile = (dir: string, file: string) => call({ op: 'close', key: `${dir}/${file}` });
export const saveMeta = (meta: RecordingMeta) =>
  call({ op: 'text', dir: meta.id, file: 'meta.json', text: JSON.stringify(meta) });

export const readMeta = async (id: string) =>
  JSON.parse(await (await getTrackFile(id, 'meta.json')).text()) as RecordingMeta;

let updates: Promise<unknown> = Promise.resolve();
/** Merges a change into the saved details, one at a time so none is lost. */
export function updateMeta(id: string, patch: Partial<RecordingMeta>): Promise<void> {
  const next = updates.then(async () => saveMeta({ ...(await readMeta(id)), ...patch }));
  updates = next.catch(() => {});
  return next;
}

/** Where MP4s are built when they will go to Downloads. */
export async function exportsDir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('exports', { create: true });
}

/** Copies left after a download. Recent ones may still be downloading. */
export async function clearOldExports() {
  const dir = await exportsDir();
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind !== 'file') continue;
    const age = Date.now() - (await (handle as FileSystemFileHandle).getFile()).lastModified;
    if (age > 3_600_000) await dir.removeEntry(name).catch(() => {});
  }
}

export function downloadFile(file: File, name: string) {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 600_000);
}

const lockName = (id: string) => `recording-${id}`;

/** Marks a recording as live until the returned function is called or the tab dies. */
export function holdLock(id: string): Promise<() => void> {
  return new Promise((ready, fail) => {
    navigator.locks
      .request(lockName(id), () => new Promise<void>((release) => ready(release)))
      .catch(fail);
  });
}

async function recordingsDir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('recordings', { create: true });
}

export async function getTrackFile(id: string, file: string): Promise<File> {
  const dir = await (await recordingsDir()).getDirectoryHandle(id);
  return (await dir.getFileHandle(file)).getFile();
}

export async function listRecordings(): Promise<RecordingEntry[]> {
  const dir = await recordingsDir();
  const live = new Set((await navigator.locks.query()).held?.map((l) => l.name));
  const out: RecordingEntry[] = [];
  for await (const [id, handle] of dir.entries()) {
    if (handle.kind !== 'directory' || live.has(lockName(id))) continue;
    try {
      const meta = await readMeta(id);
      let bytes = (await getTrackFile(id, meta.screen.file)).size;
      if (meta.camera) bytes += (await getTrackFile(id, meta.camera.file)).size;
      out.push({ meta, bytes, interrupted: meta.status !== 'done' });
    } catch (err) {
      console.warn('Skipping unreadable recording', id, err);
    }
  }
  return out.sort((a, b) => b.meta.createdAt - a.meta.createdAt);
}

export async function deleteRecording(id: string) {
  await (await recordingsDir()).removeEntry(id, { recursive: true });
}

export async function freeBytes(): Promise<number | null> {
  const { quota, usage } = await navigator.storage.estimate();
  return quota === undefined || usage === undefined ? null : quota - usage;
}
