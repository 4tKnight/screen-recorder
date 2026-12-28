// Background images, kept in the browser's private storage.
import { listRecordings } from './storage';
import { loadSettings } from './settings';

export interface SavedImage {
  id: string;
  name: string;
}
const KEY = 'background-images';

async function folder() {
  return (await navigator.storage.getDirectory()).getDirectoryHandle('backgrounds', { create: true });
}

export function listImages(): SavedImage[] {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '[]');
  } catch {
    return [];
  }
}
const store = (list: SavedImage[]) => localStorage.setItem(KEY, JSON.stringify(list));

export async function addImage(file: File): Promise<SavedImage> {
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error(`“${file.name}” could not be read as an image. Try a JPG or PNG.`);
  });
  // Nothing larger than the picture is ever shown, and photos can be huge.
  const k = Math.min(1, Math.max(1920 / bitmap.width, 1080 / bitmap.height));
  const c = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * k)), Math.max(1, Math.round(bitmap.height * k)));
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#fff'; // Behind see-through images.
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, c.width, c.height);
  bitmap.close();
  const image = { id: crypto.randomUUID(), name: file.name.replace(/\.[^.]+$/, '') || 'Image' };
  const out = await (await (await folder()).getFileHandle(image.id, { create: true })).createWritable();
  await out.write(await c.convertToBlob({ type: 'image/jpeg', quality: 0.92 }));
  await out.close();
  store([...listImages(), image]);
  return image;
}

/** Null if it no longer exists. */
export async function imageFile(id: string): Promise<File | null> {
  try {
    return await (await (await folder()).getFileHandle(id)).getFile();
  } catch {
    return null;
  }
}

/** Takes an image off the list. The file stays while any recording still uses it. */
export async function removeImage(id: string) {
  store(listImages().filter((i) => i.id !== id));
  await clearUnusedImages();
}

export async function clearUnusedImages() {
  const used = new Set(listImages().map((i) => i.id));
  const keep = (b?: { kind: string; imageId?: string }) => b?.imageId && used.add(b.imageId);
  keep(loadSettings().background);
  for (const { meta } of await listRecordings()) {
    keep(meta.edit?.background);
    keep(meta.saved?.edit.background);
  }
  const dir = await folder();
  for await (const [name, handle] of dir.entries()) {
    // Very new files may belong to an upload that is still finishing.
    if (used.has(name) || handle.kind !== 'file') continue;
    const age = Date.now() - (await (handle as FileSystemFileHandle).getFile()).lastModified;
    if (age > 60_000) await dir.removeEntry(name).catch(() => {});
  }
}
