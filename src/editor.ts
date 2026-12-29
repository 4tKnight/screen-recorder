import { backgroundControls } from './background-controls';
import { bubbleControls } from './bubble-controls';
import { compose, outputSize, pictureSize, setView, tidyScenes, viewAt } from './compose';
import type { Edit, Picture, View } from './compose';
import type { Exporter } from './exporter';
import { applyBackground, retryFailed } from './live-cutout';
import { openPlayer } from './player';
import { editFromSettings } from './settings';
import { downloadFile, getTrackFile, readMeta, updateMeta } from './storage';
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

/** Opens the preview. `onSave` runs after the edit is stored and an MP4 is wanted. */
export async function openEditor(meta: RecordingMeta, exporter: Exporter, onSave: () => Promise<void>, onClosed: () => void) {
  await closeCurrent?.();
  const edit: Edit = structuredClone(meta.edit ?? editFromSettings());
  // Empty when never stored, as after a crash, so that saving stores what is on show.
  let stored = meta.edit ? JSON.stringify(edit) : '';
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

  // ----- What is going on, from opening to a finished MP4 -----
  let ready = false;
  let preparing = false;
  let submitting = false;
  let saved = meta.saved;
  const saveButton = $<HTMLButtonElement>('save-mp4');
  const showProgress = () => {
    const s = exporter.state(meta.id);
    const now = JSON.stringify(edit);
    const busy = s.phase === 'waiting' || s.phase === 'saving';
    const place = saved ? `${saved.name} is in ${saved.folder ?? 'Downloads'}.` : '';
    const play = preparing ? 'The camera background is still loading.' : 'You can play it now.';
    let look: { state: string; title: string; detail: string; value?: number | null };
    if (!ready) {
      look = { state: 'loading', title: 'Getting your recording ready…', detail: 'You can play it in a moment.', value: null };
    } else if (busy || submitting) {
      const value = s.phase === 'saving' && s.progress > 0 ? s.progress : null;
      // While saving, `stored` is the version being saved.
      const detail = now !== stored
        ? 'Your new changes are not in this MP4. Press Save MP4 to start again with them.'
        : `${play} Keep this tab open until the MP4 is saved.`;
      look = { state: 'saving', title: 'Saving your MP4…', detail, value };
    } else if (s.phase === 'failed') look = { state: 'failed', title: 'The MP4 was not saved', detail: s.problem };
    else if (!saved) look = { state: 'unsaved', title: 'Not saved as an MP4 yet', detail: `${play} Press Save MP4 when you are happy with it.` };
    else if (now !== JSON.stringify(saved.edit))
      look = { state: 'unsaved', title: 'Your changes are not in the MP4 yet', detail: `${place} Press Save MP4 to include them.` };
    else look = { state: 'saved', title: 'MP4 saved', detail: `${place} ${play}` };

    const set = (id: string, text: string) => {
      if ($(id).textContent !== text) $(id).textContent = text; // Avoids repeat announcements.
    };
    if ($('progress').dataset.state !== look.state) $('progress').dataset.state = look.state;
    set('progress-title', look.title);
    set('progress-detail', look.detail);
    set('progress-percent', look.value ? `${Math.floor(look.value * 100)}%` : '');
    const bar = $<HTMLProgressElement>('progress-bar');
    bar.hidden = look.value === undefined;
    if (look.value) bar.value = look.value;
    else bar.removeAttribute('value'); // Moving, with no known end.
    saveButton.disabled = submitting || (busy && now === stored);
    saveButton.textContent = saveButton.disabled ? 'Saving…' : 'Save MP4';
  };
  const watch = (id: string) => {
    if (id !== meta.id) return;
    if (exporter.state(id).phase !== 'idle') return showProgress();
    void readMeta(id).then((m) => {
      saved = m.saved;
      if (!abort.signal.aborted) showProgress();
    }, () => {});
  };
  exporter.watchers.add(watch);
  abort.signal.addEventListener('abort', () => exporter.watchers.delete(watch));

  $('player-title').textContent = meta.title;
  showProgress();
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
  $('picture-size').textContent = pictureSize({ width, height });
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false })!;
  seek.max = String(duration);
  ready = true;
  watch(meta.id); // It may have finished while this was opening.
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
    preparing = note.startsWith('Preparing');
    showProgress();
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
  on(saveButton, 'click', async () => {
    submitting = true;
    showProgress();
    try {
      await persist();
      await onSave();
    } finally {
      submitting = false;
      if (!abort.signal.aborted) showProgress();
    }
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
