export const POINTS = 10;

/**
 * Numbered stops under a 1 to 10 slider. They are shortcuts for the mouse: the slider
 * itself covers the keyboard and screen readers. Returns a function that marks one.
 */
export function numberPoints(slot: HTMLElement, onPick: (point: number) => void, signal?: AbortSignal) {
  const buttons = Array.from({ length: POINTS }, (_, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.tabIndex = -1;
    b.textContent = String(i + 1);
    b.addEventListener('click', () => onPick(i + 1), { signal });
    return b;
  });
  slot.replaceChildren(...buttons);
  return (point: number) => buttons.forEach((b, i) => b.classList.toggle('on', i + 1 === point));
}
