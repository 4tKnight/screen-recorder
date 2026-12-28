// Background effects for the previews. Models load the first time they are needed.
import { cameraSize } from './compose';
import type { Background, Edit, Picture, Quality } from './compose';
import { Cutout } from './cutout';
import type { Backdrop } from './cutout';
import { imageFile } from './images';

type Loading<T> = { value?: T; error?: string };
const models = new Map<Quality, Loading<Cutout>>();
const images = new Map<string, Loading<ImageBitmap>>();

function load<K, T>(map: Map<K, Loading<T>>, key: K, start: () => Promise<T>) {
  let entry = map.get(key);
  if (!entry) {
    const made: Loading<T> = (entry = {});
    map.set(key, made);
    start().then(
      (v) => (made.value = v),
      (err) => {
        console.warn('Background effect unavailable:', err);
        made.error = err instanceof Error ? err.message : String(err);
      },
    );
  }
  return entry;
}

/** Lets a failed download be tried again the next time a preview opens. */
export function retryFailed() {
  for (const map of [models, images] as Map<unknown, Loading<unknown>>[])
    for (const [key, entry] of map) if (entry.error) map.delete(key);
}

function backdrop(b: Exclude<Background, { kind: 'none' }>): Loading<Backdrop> {
  if (b.kind !== 'image') return { value: b };
  const entry = load(images, b.imageId, async () => {
    const file = await imageFile(b.imageId);
    if (!file) throw new Error('This background image is no longer available. Choose another one.');
    return createImageBitmap(file);
  });
  return entry.value ? { value: { kind: 'image', id: b.imageId, image: entry.value } } : { error: entry.error };
}

/** The camera picture with the edit's background, and anything the user should know. */
export function applyBackground(
  edit: Edit, t: number, W: number, H: number, camera: Picture, time: number,
): { camera: Picture; status: string } {
  const b = edit.background;
  const size = cameraSize(edit, t, W, H, camera);
  if (!b || b.kind === 'none' || !size) return { camera, status: '' };
  const model = load(models, edit.cutout ?? 'detailed', () => Cutout.create(edit.cutout ?? 'detailed'));
  const back = backdrop(b);
  if (back.error) return { camera, status: back.error };
  if (model.error) return { camera, status: 'The background effect could not be loaded. Reload the page to try again.' };
  if (!model.value || !back.value) return { camera, status: 'Preparing the background…' };
  return { camera: model.value.draw(camera, time, size.width, size.height, back.value), status: '' };
}
