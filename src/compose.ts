// The one place that decides what a finished frame looks like. The editor preview
// and the MP4 export both draw through compose(), so they always match.

export type View = 'both' | 'camera' | 'screen';
/** 'wide' is no longer offered, but recordings that already use it keep it. */
export type Shape = 'circle' | 'square' | 'portrait' | 'wide';

export interface Bubble {
  /** 0..1 across the free room, so 1 stays in the corner at any size. */
  x: number;
  y: number;
  /** Height as a fraction of the output height. */
  size: number;
  shape: Shape;
}

export type Background =
  | { kind: 'none' }
  | { kind: 'blur'; amount: number }
  | { kind: 'color'; color: string }
  | { kind: 'image'; imageId: string };
/** How carefully the person is separated from the room. */
export type Quality = 'detailed' | 'fast';

/** All times are seconds on the screen recording's own clock. */
export interface Edit {
  trimStart: number;
  /** null means the end of the recording. */
  trimEnd: number | null;
  bubble: Bubble;
  /** Each view lasts until the next entry. Sorted, first entry at 0. */
  scenes: { at: number; view: View }[];
  /** Missing means none, and detailed. */
  background?: Background;
  cutout?: Quality;
}

export interface Picture {
  width: number;
  height: number;
  draw(ctx: Ctx, sx: number, sy: number, sw: number, sh: number, dx: number, dy: number, dw: number, dh: number): void;
}
export type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export const defaultEdit = (bubble?: Bubble): Edit => ({
  trimStart: 0,
  trimEnd: null,
  bubble: bubble ?? { x: 1, y: 1, size: 0.28, shape: 'circle' },
  scenes: [{ at: 0, view: 'both' }],
});

export function viewAt(edit: Edit, t: number): View {
  let view = edit.scenes[0].view;
  for (const s of edit.scenes) if (s.at <= t + 1e-6) view = s.view;
  return view;
}

/** Use `view` from `at` until the next change. */
export function setView(edit: Edit, at: number, view: View) {
  const near = edit.scenes.find((s) => Math.abs(s.at - at) < 0.1);
  if (near) near.view = view;
  else edit.scenes.push({ at, view });
  tidyScenes(edit);
}

export function tidyScenes(edit: Edit) {
  edit.scenes.sort((a, b) => a.at - b.at);
  edit.scenes = edit.scenes.filter((s, i, all) => i === 0 || s.view !== all[i - 1].view);
  edit.scenes[0].at = 0;
}

export type Resolution = 720 | 1080 | 1440 | 2160;
export const RESOLUTIONS: Record<Resolution, { width: number; height: number; label: string; recordBits: number }> = {
  720: { width: 1280, height: 720, label: '720p (smallest files)', recordBits: 2_000_000 },
  1080: { width: 1920, height: 1080, label: '1080p (recommended)', recordBits: 3_500_000 },
  1440: { width: 2560, height: 1440, label: '1440p (sharper text)', recordBits: 6_000_000 },
  2160: { width: 3840, height: 2160, label: '4K (largest files)', recordBits: 12_000_000 },
};

export const MP4_AUDIO_BITS = 160_000;
/** 5 Mbps at 1080p. Larger pictures need fewer bits per pixel. */
export const mp4VideoBits = (width: number, height: number) =>
  Math.round(Math.max(1_500_000, 5_000_000 * ((width * height) / (1920 * 1080)) ** 0.75));

/** Fits within the chosen resolution, never enlarging. H.264 needs even sides. */
export function outputSize(width: number, height: number, resolution: Resolution = 1080) {
  const max = RESOLUTIONS[resolution];
  const k = Math.min(1, max.width / width, max.height / height);
  const even = (n: number) => Math.max(2, Math.round((n * k) / 2) * 2);
  return { width: even(width), height: even(height) };
}

/** For people to read, such as "1726 × 1080". Null when it is not known. */
export const pictureSize = (p?: { width?: number; height?: number }) =>
  p?.width && p.height ? `${p.width} × ${p.height}` : null;

export function bubbleRect(b: Bubble, W: number, H: number) {
  const margin = Math.min(W, H) * 0.03;
  const ratio = b.shape === 'wide' ? 16 / 9 : b.shape === 'portrait' ? 3 / 4 : 1;
  const h = Math.min(b.size * H, (W - 2 * margin) / ratio);
  const w = h * ratio;
  const roomX = W - 2 * margin - w;
  const roomY = H - 2 * margin - h;
  return { x: margin + b.x * roomX, y: margin + b.y * roomY, w, h, roomX, roomY };
}

function cover(ctx: Ctx, p: Picture, x: number, y: number, w: number, h: number) {
  const k = Math.max(w / p.width, h / p.height);
  const sw = w / k;
  const sh = h / k;
  p.draw(ctx, (p.width - sw) / 2, (p.height - sh) / 2, sw, sh, x, y, w, h);
}

/** How large the whole camera picture is drawn at a time, or null if it is not on show. */
export function cameraSize(edit: Edit, t: number, W: number, H: number, camera: { width: number; height: number }) {
  const view = viewAt(edit, t);
  if (view === 'screen') return null;
  const box = view === 'camera' ? { w: W, h: H } : bubbleRect(edit.bubble, W, H);
  const k = Math.min(Math.max(box.w / camera.width, box.h / camera.height), 1080 / camera.height);
  return { width: Math.max(2, Math.round(camera.width * k)), height: Math.max(2, Math.round(camera.height * k)) };
}

export function compose(ctx: Ctx, W: number, H: number, edit: Edit, t: number, screen: Picture | null, camera: Picture | null) {
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, W, H);
  const view = viewAt(edit, t);
  if (view === 'camera' && camera) {
    cover(ctx, camera, 0, 0, W, H);
    return;
  }
  if (screen) {
    // Contain: the shared window may have been resized while recording.
    const k = Math.min(W / screen.width, H / screen.height);
    let w = screen.width * k;
    let h = screen.height * k;
    if (W - w < 2) w = W; // Rounding to even sides must not leave a black hairline.
    if (H - h < 2) h = H;
    screen.draw(ctx, 0, 0, screen.width, screen.height, (W - w) / 2, (H - h) / 2, w, h);
  }
  if (view === 'both' && camera) {
    const r = bubbleRect(edit.bubble, W, H);
    ctx.save();
    ctx.beginPath();
    if (edit.bubble.shape === 'circle') ctx.arc(r.x + r.w / 2, r.y + r.h / 2, r.h / 2, 0, Math.PI * 2);
    else ctx.roundRect(r.x, r.y, r.w, r.h, r.h * 0.08);
    ctx.clip();
    cover(ctx, camera, r.x, r.y, r.w, r.h);
    ctx.restore();
  }
}
