import type { Background, Quality } from './compose';
import { addImage, imageFile, listImages, removeImage } from './images';
import { numberPoints, POINTS } from './points';

const template = document.getElementById('background-template') as HTMLTemplateElement;
for (const slot of document.querySelectorAll('[data-background-slot]')) slot.append(template.content.cloneNode(true));

/** Blur is chosen as 1 to 10 and stored as 0 to 1. */
const toPoint = (amount: number) => Math.round(amount * (POINTS - 1)) + 1;
const toAmount = (point: number) => (point - 1) / (POINTS - 1);

/** Camera background controls, shared by the editor and the settings page. */
export function backgroundControls(o: {
  root: HTMLElement;
  /** Changed in place. */
  target: { background?: Background; cutout?: Quality };
  onChange(): void;
  signal?: AbortSignal;
}) {
  const { target, signal } = o;
  const root = o.root.querySelector<HTMLElement>('[data-background-slot]')!;
  const find = <T extends HTMLElement>(s: string) => root.querySelector<T>(s)!;
  const kinds = root.querySelectorAll<HTMLElement>('[data-kind]');
  const blur = find<HTMLInputElement>('[data-blur]');
  const markPoint = numberPoints(find('[data-blur-points]'), (p) => change({ kind: 'blur', amount: toAmount(p) }), signal);
  const picker = find<HTMLInputElement>('[data-color-picker]');
  const swatches = root.querySelectorAll<HTMLElement>('[data-color]');
  const quality = find<HTMLSelectElement>('[data-quality]');
  const upload = find<HTMLInputElement>('[data-upload]');
  const problem = find('[data-image-problem]');
  const gallery = find('[data-gallery]');
  // Remembered so switching between kinds does not lose a choice.
  const last: { amount: number; color: string; imageId?: string } = { amount: toAmount(5), color: '#2f5d62', imageId: listImages()[0]?.id };
  /** The image tab is open but nothing has been chosen yet. */
  let choosing = false;
  let urls: string[] = [];

  const current = () => target.background ?? { kind: 'none' as const };
  const change = (b: Background) => {
    choosing = false;
    target.background = b;
    refresh();
    o.onChange();
  };

  function refresh() {
    const b = current();
    if (b.kind === 'blur') last.amount = b.amount;
    if (b.kind === 'color') last.color = b.color;
    if (b.kind === 'image') last.imageId = b.imageId;
    const kind = choosing ? 'image' : b.kind;
    for (const k of kinds) k.setAttribute('aria-pressed', String(k.dataset.kind === kind));
    for (const p of root.querySelectorAll<HTMLElement>('[data-panel]'))
      p.hidden = !p.dataset.panel!.split(' ').includes(kind);
    blur.value = String(toPoint(last.amount));
    markPoint(toPoint(last.amount));
    picker.value = last.color;
    for (const s of swatches) s.setAttribute('aria-pressed', String(s.dataset.color === last.color));
    quality.value = target.cutout ?? 'detailed';
    for (const g of gallery.querySelectorAll<HTMLElement>('[data-image]'))
      g.setAttribute('aria-pressed', String(b.kind === 'image' && g.dataset.image === b.imageId));
  }

  async function showGallery() {
    const items = await Promise.all(listImages().map(async (i) => ({ ...i, file: await imageFile(i.id) })));
    if (signal?.aborted) return;
    urls.forEach((u) => URL.revokeObjectURL(u));
    urls = [];
    gallery.replaceChildren(
      ...items.filter((i) => i.file).map((i) => {
        const url = URL.createObjectURL(i.file!);
        urls.push(url);
        const cell = document.createElement('div');
        const use = document.createElement('button');
        use.type = 'button';
        use.className = 'thumb';
        use.dataset.image = i.id;
        use.title = i.name;
        const img = document.createElement('img');
        img.src = url;
        img.alt = i.name;
        use.append(img);
        use.onclick = () => change({ kind: 'image', imageId: i.id });
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'link';
        remove.textContent = 'Remove';
        remove.setAttribute('aria-label', `Remove ${i.name}`);
        remove.onclick = async () => {
          const b = current();
          if (last.imageId === i.id) last.imageId = undefined;
          await removeImage(i.id);
          // Blur rather than nothing, so removing a picture never reveals the room.
          if (b.kind === 'image' && b.imageId === i.id) change({ kind: 'blur', amount: last.amount });
          await showGallery();
        };
        cell.append(use, remove);
        return cell;
      }),
    );
    refresh();
  }

  for (const k of kinds)
    k.addEventListener('click', () => {
      const kind = k.dataset.kind as Background['kind'];
      if (kind === 'none') change({ kind });
      else if (kind === 'blur') change({ kind, amount: last.amount });
      else if (kind === 'color') change({ kind, color: last.color });
      else {
        const id = last.imageId ?? listImages()[0]?.id;
        if (id) return change({ kind, imageId: id });
        choosing = true;
        refresh();
      }
    }, { signal });
  blur.addEventListener('input', () => change({ kind: 'blur', amount: toAmount(Number(blur.value)) }), { signal });
  picker.addEventListener('input', () => change({ kind: 'color', color: picker.value }), { signal });
  for (const s of swatches)
    s.addEventListener('click', () => change({ kind: 'color', color: s.dataset.color! }), { signal });
  quality.addEventListener('change', () => {
    target.cutout = quality.value as Quality;
    o.onChange();
  }, { signal });
  upload.addEventListener('change', async () => {
    problem.hidden = true;
    let added: string | null = null;
    for (const file of upload.files ?? [])
      try {
        added = (await addImage(file)).id;
      } catch (err) {
        problem.textContent = err instanceof Error ? err.message : String(err);
        problem.hidden = false;
      }
    upload.value = '';
    if (signal?.aborted) return;
    if (added) change({ kind: 'image', imageId: added });
    await showGallery();
  }, { signal });
  signal?.addEventListener('abort', () => urls.forEach((u) => URL.revokeObjectURL(u)));

  problem.hidden = true;
  refresh();
  void showGallery();
  return { refreshGallery: showGallery };
}
