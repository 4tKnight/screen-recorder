import { bubbleRect } from './compose';
import type { Bubble, Shape } from './compose';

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
  const refresh = () => {
    size.value = String(bubble.size);
    size.setAttribute('aria-valuetext', `${Math.round(bubble.size * 100)}% of the height`);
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
  size.addEventListener('input', () => change({ size: Number(size.value) }), { signal });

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
