import { getTrackFile } from './storage';
import type { RecordingMeta } from './storage';

/** Recorded files carry no duration, so make the browser work it out by seeking far ahead. */
async function load(video: HTMLVideoElement, url: string) {
  video.preload = 'auto';
  video.src = url;
  await new Promise<void>((resolve, reject) => {
    video.addEventListener('loadedmetadata', () => resolve(), { once: true });
    video.addEventListener('error', () => reject(new Error('This recording has no playable video.')), { once: true });
  });
  if (Number.isFinite(video.duration)) return;
  await new Promise<void>((resolve) => {
    const check = () => {
      if (!Number.isFinite(video.duration)) return;
      video.removeEventListener('durationchange', check);
      resolve();
    };
    video.addEventListener('durationchange', check);
    video.currentTime = 1e10;
  });
  await new Promise<void>((resolve) => {
    video.addEventListener('seeked', () => resolve(), { once: true });
    video.currentTime = 0;
  });
}

/** Plays the screen file with the camera file following it. The elements need not be on the page. */
export async function openPlayer(
  meta: RecordingMeta,
  screen: HTMLVideoElement,
  camera: HTMLVideoElement,
): Promise<{ hasCamera: boolean; close: () => void }> {
  const urls: string[] = [];
  const abort = new AbortController();
  const close = () => {
    abort.abort();
    for (const v of [screen, camera]) {
      v.pause();
      v.removeAttribute('src');
      v.load();
    }
    urls.forEach((u) => URL.revokeObjectURL(u));
  };
  const loadFile = async (video: HTMLVideoElement, file: string) => {
    const url = URL.createObjectURL(await getTrackFile(meta.id, file));
    urls.push(url);
    await load(video, url);
  };

  try {
    await loadFile(screen, meta.screen.file);
  } catch (err) {
    close();
    throw err;
  }
  if (!meta.camera) return { hasCamera: false, close };
  try {
    await loadFile(camera, meta.camera.file);
  } catch {
    return { hasCamera: false, close }; // The screen recording is still worth showing without the camera.
  }
  camera.muted = true;

  const target = () =>
    Math.min(camera.duration, Math.max(0, screen.currentTime - meta.cameraOffsetMs / 1000));
  const align = (tolerance: number) => {
    if (Math.abs(camera.currentTime - target()) > tolerance) camera.currentTime = target();
  };
  const on = (event: string, fn: () => void) =>
    screen.addEventListener(event, fn, { signal: abort.signal });
  on('play', () => {
    align(0.05);
    void camera.play().catch(() => {});
  });
  on('pause', () => {
    camera.pause();
    align(0.02);
  });
  on('waiting', () => camera.pause());
  on('playing', () => void camera.play().catch(() => {}));
  on('seeking', () => align(0.02));
  on('ratechange', () => (camera.playbackRate = screen.playbackRate));
  on('timeupdate', () => align(0.15));
  return { hasCamera: true, close };
}
