import { defaultEdit } from './compose';
import type { Background, Bubble, Edit, Quality, Resolution, View } from './compose';

/** What every new recording starts with. */
export interface Settings {
  resolution: Resolution;
  view: View;
  bubble: Bubble;
  background: Background;
  cutout: Quality;
}

const KEY = 'settings';
const parse = (key: string) => {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
};

export function loadSettings(): Settings {
  const base = defaultEdit().bubble;
  const saved = parse(KEY) as Partial<Settings> | null;
  // 'bubble' is where the look was remembered before there was a settings page.
  const bubble: Bubble = { ...base, ...(saved?.bubble ?? parse('bubble')) };
  if (bubble.shape === 'wide') bubble.shape = 'square'; // No longer offered.
  return {
    resolution: saved?.resolution ?? 1080,
    view: saved?.view ?? 'both',
    bubble,
    background: saved?.background ?? { kind: 'none' },
    cutout: saved?.cutout ?? 'detailed',
  };
}
export const saveSettings = (s: Settings) => localStorage.setItem(KEY, JSON.stringify(s));

export function editFromSettings(): Edit {
  const { bubble, view, background, cutout } = loadSettings();
  return { ...defaultEdit(bubble), scenes: [{ at: 0, view }], background, cutout };
}
