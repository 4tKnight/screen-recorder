import { backgroundControls } from './background-controls';
import { bubbleControls } from './bubble-controls';
import { compose, defaultEdit, MP4_AUDIO_BITS, mp4VideoBits, outputSize, pictureSize, RESOLUTIONS } from './compose';
import type { Picture, Resolution, View } from './compose';
import { applyBackground, retryFailed } from './live-cutout';
import { loadSettings, saveSettings } from './settings';

const page = document.getElementById('settings')!;
const canvas = document.getElementById('settings-canvas') as HTMLCanvasElement;
const camera = document.createElement('video');
camera.muted = camera.playsInline = true;

const fromCanvas = (c: HTMLCanvasElement): Picture => ({
  width: c.width,
  height: c.height,
  draw: (ctx, ...a) => ctx.drawImage(c, ...a),
});
function sketch(w: number, h: number, paint: (x: CanvasRenderingContext2D) => void) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  paint(c.getContext('2d')!);
  return fromCanvas(c);
}
/** Stand-in for whatever will be shared. */
const slide = sketch(1280, 720, (x) => {
  x.fillStyle = '#e8f0f8';
  x.fillRect(0, 0, 1280, 720);
  x.fillStyle = '#000000';
  x.font = '600 52px system-ui, sans-serif';
  x.fillText('Your screen', 90, 130);
  x.fillStyle = '#b9cde0';
  [820, 940, 700, 880, 560].forEach((w, i) => x.fillRect(90, 200 + i * 62, w, 24));
});
/** Stand-in for the camera when it is off. */
const person = sketch(1280, 720, (x) => {
  x.fillStyle = '#084f85';
  x.fillRect(0, 0, 1280, 720);
  x.fillStyle = '#e8f0f8';
  x.beginPath();
  x.arc(640, 290, 120, 0, Math.PI * 2);
  x.ellipse(640, 700, 260, 240, 0, 0, Math.PI * 2);
  x.fill();
});

const settings = loadSettings();
const edit = defaultEdit(settings.bubble);
const ctx = canvas.getContext('2d', { alpha: false })!;
canvas.width = 1280;
canvas.height = 720;
let raf = 0;

const views = page.querySelectorAll<HTMLElement>('[data-default-view]');
const resolution = document.getElementById('resolution') as HTMLSelectElement;

function refresh() {
  for (const b of views) b.setAttribute('aria-pressed', String(b.dataset.defaultView === settings.view));
  edit.scenes = [{ at: 0, view: settings.view }];
  edit.background = settings.background;
  edit.cutout = settings.cutout;
  const { width, height } = RESOLUTIONS[settings.resolution];
  const mb = ((mp4VideoBits(width, height) + MP4_AUDIO_BITS) * 60) / 8e6;
  // An estimate: browser zoom shifts devicePixelRatio, and another monitor may be the one shared.
  const own = outputSize(screen.width * devicePixelRatio, screen.height * devicePixelRatio, settings.resolution);
  document.getElementById('resolution-hint')!.textContent =
    `Up to about ${Math.round(mb)} MB a minute for the MP4. ` +
    (settings.resolution > 1080
      ? 'Higher resolutions take longer to save and may drop frames on slower computers. '
      : '') +
    `Sharing this whole screen gives about ${pictureSize(own)}. A smaller window or tab keeps its own size.`;
}
const changed = () => {
  saveSettings(settings);
  refresh();
};

for (const r of Object.keys(RESOLUTIONS).map(Number) as Resolution[])
  resolution.append(new Option(RESOLUTIONS[r].label, String(r)));
resolution.value = String(settings.resolution);
resolution.addEventListener('change', () => {
  settings.resolution = Number(resolution.value) as Resolution;
  changed();
});
for (const b of views)
  b.addEventListener('click', () => {
    settings.view = b.dataset.defaultView as View;
    changed();
  });
bubbleControls({
  root: page,
  canvas,
  bubble: settings.bubble,
  visible: () => settings.view === 'both',
  onChange: changed,
});
const background = backgroundControls({ root: page, target: settings, onChange: changed });
const status = page.querySelector<HTMLElement>('[data-background-status]')!;
refresh();

function draw() {
  raf = requestAnimationFrame(draw);
  const live = camera.srcObject && camera.readyState >= 2;
  let shown: Picture = person;
  let note = '';
  if (live) {
    const raw: Picture = { width: camera.videoWidth, height: camera.videoHeight, draw: (c, ...a) => c.drawImage(camera, ...a) };
    ({ camera: shown, status: note } = applyBackground(edit, 0, canvas.width, canvas.height, raw, camera.currentTime));
  } else if (settings.background.kind !== 'none') note = 'Turn on your camera on the Record page to preview the background.';
  if (status.textContent !== note) status.textContent = note;
  compose(ctx, canvas.width, canvas.height, edit, 0, slide, shown);
}

let wasOpen = false;
/** Keeps the preview running only while the page is on show. */
export function showSettings(show: boolean, track: MediaStreamTrack | null) {
  cancelAnimationFrame(raf);
  camera.srcObject = show && track ? new MediaStream([track]) : null;
  if (!show) {
    wasOpen = false;
    return;
  }
  if (!wasOpen) {
    retryFailed();
    void background.refreshGallery(); // The editor may have added images.
  }
  wasOpen = true;
  if (track) void camera.play().catch(() => {});
  draw();
}
