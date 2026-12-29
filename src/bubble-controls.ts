import { bubbleRect } from './compose';
import type { Bubble, Shape } from './compose';
import { numberPoints, POINTS } from './points';

/** Size is chosen as 1 to 10 and stored as a share of the picture's height. */
const SMALLEST = 0.12;
const LARGEST = 0.6;
const toSize = (point: number) =>
  Number((SMALLEST + ((point - 1) / (POINTS - 1)) * (LARGEST - SMALLEST)).toFixed(3));
/** The nearest point, for sizes chosen before there were points. */
const toPoint = (size: number) =>
  Math.min(POINTS, Math.max(1, Math.round(((size - SMALLEST) / (LARGEST - SMALLEST)) * (POINTS - 1)) + 1));

/**
 * Shape, size, corner and drag controls for the camera bubble. The editor and the
 * settings page both use these, so they always behave the same.
 */
export function bubbleControls(o: {
  root: HTMLElement;
  canvas: HTMLCanvasElement;
  bubble: Bubble;
  /** Whether the bubble is on show, so can be dragged. */
  visible(): boolean;
  onChange(): void;
  signal?: AbortSignal;
}) {
  const { root, canvas, bubble, signal } = o;
  const size = root.querySelector<HTMLInputElement>('[data-size]')!;
  const shapes = root.querySelectorAll<HTMLElement>('[data-shape]');
  const markPoint = numberPoints(root.querySelector('[data-size-points]')!, (p) => change({ size: toSize(p) }), signal);
  const refresh = () => {
    size.value = String(toPoint(bubble.size));
    markPoint(toPoint(bubble.size));
    for (const b of shapes) b.setAttribute('aria-pressed', String(b.dataset.shape === bubble.shape));
  };
  const change = (patch: Partial<Bubble>) => {
    Object.assign(bubble, patch);
    refresh();
    o.onChange();
  };

  for (const b of shapes)
    b.addEventListener('click', () => change({ shape: b.dataset.shape as Shape }), { signal });
  for (const b of root.querySelectorAll<HTMLElement>('[data-corner]'))
    b.addEventListener('click', () => {
      const [x, y] = b.dataset.corner!.split(',').map(Number);
      change({ x, y });
    }, { signal });
  size.addEventListener('input', () => change({ size: toSize(Number(size.value)) }), { signal });

  let grab: { dx: number; dy: number } | null = null;
  const point = (e: PointerEvent) => {
    const box = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - box.left) / box.width) * canvas.width,
      y: ((e.clientY - box.top) / box.height) * canvas.height,
    };
  };
  const rect = () => bubbleRect(bubble, canvas.width, canvas.height);
  const inside = (p: { x: number; y: number }) => {
    const r = rect();
    return o.visible() && p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h ? r : null;
  };
  canvas.addEventListener('pointerdown', (e) => {
    const p = point(e);
    const r = inside(p);
    if (!r) return;
    grab = { dx: p.x - r.x, dy: p.y - r.y };
    canvas.setPointerCapture(e.pointerId);
    e.preventDefault();
  }, { signal });
  canvas.addEventListener('pointermove', (e) => {
    const p = point(e);
    if (!grab) {
      canvas.style.cursor = inside(p) ? 'grab' : '';
      return;
    }
    canvas.style.cursor = 'grabbing';
    const r = rect();
    const place = (pos: number, now: number, at: number, room: number) =>
      room <= 0 ? at : Math.min(1, Math.max(0, at + (pos - now) / room));
    change({ x: place(p.x - grab.dx, r.x, bubble.x, r.roomX), y: place(p.y - grab.dy, r.y, bubble.y, r.roomY) });
  }, { signal });
  for (const type of ['pointerup', 'pointercancel'] as const)
    canvas.addEventListener(type, () => (grab = null), { signal });

  refresh();
}
