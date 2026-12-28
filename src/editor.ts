import { backgroundControls } from './background-controls';
import { bubbleControls } from './bubble-controls';
import { compose, outputSize, setView, tidyScenes, viewAt } from './compose';
import type { Edit, Picture, View } from './compose';
import { applyBackground, retryFailed } from './live-cutout';
import { openPlayer } from './player';
import { editFromSettings } from './settings';
import { downloadFile, getTrackFile, updateMeta } from './storage';
import type { RecordingMeta } from './storage';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const dialog = $<HTMLDialogElement>('player');
const canvas = $<HTMLCanvasElement>('canvas');
const seek = $<HTMLInputElement>('seek');
const playButton = $<HTMLButtonElement>('play');
const names: Record<View, string> = { both: 'Screen and camera', camera: 'Camera only', screen: 'Screen only' };

const time = (s: number) => `${Math.floor(s / 60)}:${(Math.floor(s * 10) / 10 % 60).toFixed(1).padStart(4, '0')}`;

const picture = (v: HTMLVideoElement): Picture => ({
  width: v.videoWidth,
  height: v.videoHeight,
  draw: (ctx, ...a) => ctx.drawImage(v, ...a),
});

let closeCurrent: (() => Promise<void>) | null = null;

/** Opens the editor. `onSave` runs after the edit is stored and an MP4 is wanted. */
export async function openEditor(meta: RecordingMeta, onSave: () => void, onClosed: () => void) {
  await closeCurrent?.();
  const edit: Edit = structuredClone(meta.edit ?? editFromSettings());
  let stored = JSON.stringify(edit);
  const screen = document.createElement('video');
  const camera = document.createElement('video');
  screen.playsInline = camera.playsInline = true;
  const abort = new AbortController();
  const on = <T extends EventTarget>(el: T, type: string, fn: (e: Event) => void) =>
    el.addEventListener(type, fn, { signal: abort.signal });
  let media: { hasCamera: boolean; close: () => void } | null = null;
  let raf = 0;

  const persist = async () => {
    const now = JSON.stringify(edit);
    if (now === stored) return;
    stored = now;
    await updateMeta(meta.id, { edit: JSON.parse(now) });
  };
  let closing: Promise<void> | null = null;
  const close = () =>
    (closing ??= (async () => {
      abort.abort();
      cancelAnimationFrame(raf);
      media?.close();
      closeCurrent = null;
      if (dialog.open) dialog.close();
      await persist();
      onClosed();
    })());
  closeCurrent = close;

  $('player-title').textContent = meta.title;
  $('editor').hidden = true;
  $('player-loading').hidden = false;
  dialog.showModal();
  on(dialog, 'close', () => void close());
  on($('player-close'), 'click', () => void close());

  try {
    media = await openPlayer(meta, screen, camera);
  } catch (err) {
    await close();
    throw err;
  }
  if (abort.signal.aborted) return media.close();

  const { hasCamera } = media;
  const duration = screen.duration;
  const end = () => Math.min(edit.trimEnd ?? duration, duration);
  const { width, height } = outputSize(screen.videoWidth, screen.videoHeight, meta.resolution);
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false })!;
  seek.max = String(duration);
  $('player-loading').hidden = true;
  $('editor').hidden = false;
  for (const el of dialog.querySelectorAll<HTMLElement>('[data-needs-camera]')) el.hidden = !hasCamera;

  // ----- Controls that mirror the edit -----
  const refresh = () => {
    const pct = (t: number) => `${(t / duration) * 100}%`;
    $('scenes').replaceChildren(
      ...edit.scenes.map((s, i) => {
        const bar = document.createElement('span');
        const until = edit.scenes[i + 1]?.at ?? duration;
        bar.className = `scene ${s.view}`;
        bar.style.left = pct(s.at);
        bar.style.width = pct(until - s.at);
        return bar;
      }),
    );
    $('cut-start').style.width = pct(edit.trimStart);
    $('cut-end').style.width = pct(duration - end());
    $('trim-text').textContent = `Keeps ${time(edit.trimStart)} to ${time(end())}`;
    $<HTMLButtonElement>('trim-reset').disabled = edit.trimStart === 0 && edit.trimEnd === null;
    $('scene-list').replaceChildren(
      ...edit.scenes.map((s, i) => {
        const li = document.createElement('li');
        const go = document.createElement('button');
        go.type = 'button';
        go.className = 'link';
        go.textContent = `${time(s.at)} ${names[s.view]}`;
        go.onclick = () => (screen.currentTime = s.at);
        li.append(go);
        if (i > 0) {
          const remove = document.createElement('button');
          remove.type = 'button';
          remove.className = 'link';
          remove.textContent = 'Remove';
          remove.setAttribute('aria-label', `Remove the change at ${time(s.at)}`);
          remove.onclick = () => {
            edit.scenes.splice(i, 1);
            tidyScenes(edit);
            refresh();
          };
          li.append(remove);
        }
        return li;
      }),
    );
  };

  const status = dialog.querySelector<HTMLElement>('[data-background-status]')!;
  const frame = () => {
    raf = requestAnimationFrame(frame);
    const t = screen.currentTime;
    if (!screen.paused && t >= end() - 0.02) {
      screen.pause();
      screen.currentTime = end();
    }
    const camTime = t - meta.cameraOffsetMs / 1000;
    const showCamera = hasCamera && camera.readyState >= 2 && camTime > -0.5 && camTime < camera.duration + 1;
    let cam: Picture | null = null;
    let note = '';
    if (showCamera) ({ camera: cam, status: note } = applyBackground(edit, t, width, height, picture(camera), camera.currentTime));
    if (status.textContent !== note) status.textContent = note;
    compose(ctx, width, height, edit, t, picture(screen), cam);
    if (document.activeElement !== seek || !screen.paused) seek.value = String(t);
    seek.setAttribute('aria-valuetext', time(t));
    $('time').textContent = `${time(t)} / ${time(duration)}`;
    playButton.textContent = screen.paused ? 'Play' : 'Pause';
    const view = viewAt(edit, t);
    for (const b of document.querySelectorAll<HTMLElement>('[data-view]'))
      b.setAttribute('aria-pressed', String(b.dataset.view === view));
  };

  on(playButton, 'click', () => {
    if (!screen.paused) return screen.pause();
    if (screen.currentTime >= end() - 0.05 || screen.currentTime < edit.trimStart) screen.currentTime = edit.trimStart;
    void screen.play();
  });
  on(seek, 'input', () => (screen.currentTime = Number(seek.value)));
  for (const b of document.querySelectorAll<HTMLElement>('[data-view]'))
    on(b, 'click', () => {
      setView(edit, screen.currentTime, b.dataset.view as View);
      refresh();
    });
  retryFailed();
  backgroundControls({ root: dialog, target: edit, onChange: () => {}, signal: abort.signal });
  bubbleControls({
    root: dialog,
    canvas,
    bubble: edit.bubble,
    visible: () => hasCamera && viewAt(edit, screen.currentTime) === 'both',
    onChange: () => {},
    signal: abort.signal,
  });

  on($('trim-start'), 'click', () => {
    edit.trimStart = Math.min(screen.currentTime, duration - 0.5);
    if (end() - edit.trimStart < 0.5) edit.trimEnd = null;
    refresh();
  });
  on($('trim-end'), 'click', () => {
    edit.trimEnd = Math.max(screen.currentTime, 0.5);
    if (edit.trimEnd - edit.trimStart < 0.5) edit.trimStart = 0;
    if (edit.trimEnd >= duration - 0.05) edit.trimEnd = null;
    refresh();
  });
  on($('trim-reset'), 'click', () => {
    edit.trimStart = 0;
    edit.trimEnd = null;
    refresh();
  });

  // ----- Saving -----
  on($('save-mp4'), 'click', async () => {
    await close();
    onSave();
  });
  for (const which of ['screen', 'camera'] as const)
    on($(`original-${which}`), 'click', async () => {
      const track = meta[which];
      if (!track) return;
      const name = `${meta.title.replace(/[\\/:*?"<>|]/g, '-')} (${which}).${track.file.split('.').pop()}`;
      downloadFile(await getTrackFile(meta.id, track.file), name);
    });

  screen.currentTime = edit.trimStart;
  refresh();
  frame();
  playButton.focus();
}
