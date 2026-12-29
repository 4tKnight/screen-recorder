import { explainError, meterMic, openTrack } from './devices';
import { outputSize, pictureSize } from './compose';
import { openEditor } from './editor';
import { Exporter } from './exporter';
import { canPickFolder, currentFolder, hasAccess, pickFolder } from './folder';
import { pickScreen, RecordingSession, supportProblem } from './recorder';
import { clearUnusedImages } from './images';
import { editFromSettings, loadSettings } from './settings';
import { showSettings } from './settings-page';
import './theme';
import { clearOldExports, deleteRecording, freeBytes, listRecordings, updateMeta } from './storage';
import type { RecordingEntry, RecordingMeta } from './storage';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const preview = $<HTMLVideoElement>('preview');
const selects = { camera: $<HTMLSelectElement>('camera'), mic: $<HTMLSelectElement>('mic') };
const titleInput = $<HTMLInputElement>('title');
const systemAudio = $<HTMLInputElement>('system-audio');
const LOW_SPACE = 1e9;

type State = 'setup' | 'countdown' | 'recording' | 'paused' | 'saving';
type Kind = 'camera' | 'mic';

const tracks: Record<Kind, MediaStreamTrack | null> = { camera: null, mic: null };
let stopMeter = () => {};
let session: RecordingSession | null = null;

const exporter = new Exporter({
  onProgress(id) {
    const el = document.querySelector<HTMLElement>(`[data-id="${id}"] .status`);
    const text = exporter.status(id);
    if (el && text) el.textContent = text;
  },
  onSettled(_id, problem) {
    if (problem) notice(problem);
    void showLibrary();
  },
});

const getState = () => document.body.dataset.state as State;
function setState(s: State) {
  document.body.dataset.state = s;
  $('live-status').textContent = s === 'paused' ? 'Paused' : s === 'saving' ? 'Saving…' : 'Recording';
  $('pause').textContent = s === 'paused' ? 'Resume' : 'Pause';
  for (const b of ['pause', 'stop']) $<HTMLButtonElement>(b).disabled = s === 'saving';
}

function notice(message: string | null) {
  $('notice').hidden = !message;
  $('notice').textContent = message ?? '';
}

// ---------- Camera and microphone ----------

const pref = (kind: Kind) => localStorage.getItem(`device-${kind}`) ?? '';

async function fillDevices() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  for (const kind of ['camera', 'mic'] as const) {
    const type = kind === 'camera' ? 'videoinput' : 'audioinput';
    const found = devices.filter((d) => d.kind === type && d.deviceId);
    const name = kind === 'camera' ? 'camera' : 'microphone';
    const options = found.map((d, i) => new Option(d.label || `${name} ${i + 1}`, d.deviceId));
    if (!options.length) options.push(new Option(`Default ${name}`, ''));
    options.push(new Option(`No ${name}`, 'none'));
    selects[kind].replaceChildren(...options);
    const current = tracks[kind]?.getSettings().deviceId ?? (pref(kind) === 'none' ? 'none' : '');
    selects[kind].value = current;
    if (selects[kind].selectedIndex < 0) selects[kind].value = 'none';
  }
}

const requests = { camera: 0, mic: 0 };

async function useDevice(kind: Kind, value: string) {
  const request = ++requests[kind];
  tracks[kind]?.stop();
  tracks[kind] = null;
  let problem: string | null = null;
  if (value !== 'none') {
    try {
      const track = await openTrack(kind, value);
      if (request !== requests[kind]) {
        track.stop(); // A newer choice was made while this one was opening.
        return;
      }
      tracks[kind] = track;
      track.addEventListener('ended', () => {
        if (tracks[kind] !== track) return;
        tracks[kind] = null;
        showDevice(kind);
        if (getState() === 'setup') void fillDevices();
      });
    } catch (err) {
      problem = explainError(kind, err);
    }
  }
  showDevice(kind);
  if (problem) notice(problem);
}

function showDevice(kind: Kind) {
  const track = tracks[kind];
  if (kind === 'camera') {
    preview.srcObject = track ? new MediaStream([track]) : null;
    preview.hidden = !track;
    $('stage-empty').hidden = !!track;
    showSettings(document.body.dataset.page === 'settings', track);
    return;
  }
  stopMeter();
  const bars = document.querySelectorAll<HTMLElement>('.meter span');
  const show = (level: number) => bars.forEach((b) => (b.style.transform = `scaleX(${level})`));
  show(0);
  stopMeter = track ? meterMic(track, show) : () => {};
}

for (const kind of ['camera', 'mic'] as const)
  selects[kind].addEventListener('change', async () => {
    notice(null);
    localStorage.setItem(`device-${kind}`, selects[kind].value);
    await useDevice(kind, selects[kind].value);
    await fillDevices();
  });

navigator.mediaDevices?.addEventListener('devicechange', () => {
  if (getState() === 'setup') void fillDevices();
});

// ---------- Recording ----------

const clock = (ms: number) => {
  const s = Math.floor(ms / 1000);
  const mm = Math.floor(s / 60) % 60;
  const ss = String(s % 60).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
};

function tick() {
  if (!session || !['recording', 'paused'].includes(getState())) return;
  const time = clock(session.elapsedMs);
  $('timer').textContent = time;
  document.title = session.paused ? `Paused ${time}` : `● ${time}`;
}
setInterval(tick, 250);

async function countdown(screen: MediaStream) {
  const box = $('countdown');
  box.hidden = false;
  try {
    for (const n of [3, 2, 1]) {
      box.textContent = document.title = String(n);
      await new Promise((r) => setTimeout(r, 1000));
      if (screen.getVideoTracks()[0].readyState === 'ended') return false;
    }
    return true;
  } finally {
    box.hidden = true;
  }
}

function backToSetup() {
  session = null;
  document.title = 'Lesson Recorder';
  setState('setup');
  exporter.setPaused(false);
}

$('setup').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (getState() !== 'setup' || $<HTMLButtonElement>('start').disabled) return;
  const start = $<HTMLButtonElement>('start');
  start.disabled = true;
  notice(null);
  const { resolution } = loadSettings();
  let screen: MediaStream | null = null;
  try {
    screen = await pickScreen(systemAudio.checked, resolution);
    exporter.setPaused(true);
    setState('countdown');
    // Ask the browser not to clear recordings when the disk gets tight.
    void navigator.storage.persist?.();
    if (!(await countdown(screen))) {
      backToSetup();
      notice('Screen sharing was stopped before recording began.');
      return;
    }
    const hasSystemAudio = screen.getAudioTracks().length > 0;
    const next = new RecordingSession(
      { title: titleInput.value.trim() || 'Untitled lesson', resolution, screen, camera: tracks.camera, mic: tracks.mic },
      { onWarning: notice, onEnded: (reason) => void finish(reason) },
    );
    session = next;
    await next.start();
    if (getState() !== 'countdown') return; // Sharing ended while starting up.
    setState('recording');
    const shared = screen.getVideoTracks()[0].getSettings();
    const picture = shared.width && shared.height ? outputSize(shared.width, shared.height, resolution) : null;
    $('sources').textContent = [
      picture ? `Screen at ${pictureSize(picture)}` : 'Screen',
      tracks.camera ? 'camera' : 'no camera',
      tracks.mic ? 'microphone' : 'no microphone',
      ...(hasSystemAudio ? ['computer sound'] : []),
    ].join(', ');
    const warnings = [];
    if (systemAudio.checked && !hasSystemAudio)
      warnings.push('Computer sound is not being recorded: it was not shared, or this source does not support it.');
    const free = await freeBytes();
    if (free !== null && free < LOW_SPACE) warnings.push('Storage is low, so a long recording may stop early.');
    if (warnings.length) notice(warnings.join(' '));
    tick();
  } catch (err) {
    screen?.getTracks().forEach((t) => t.stop());
    backToSetup();
    const cancelled = err instanceof DOMException && err.name === 'NotAllowedError' && !screen;
    notice(
      cancelled
        ? 'No screen was chosen. If your Mac blocked it, allow your browser in System Settings → Privacy & Security → Screen Recording, then restart the browser.'
        : `Recording could not start. ${err instanceof Error ? err.message : ''}`,
    );
  } finally {
    start.disabled = false;
  }
});

async function finish(reason: string | null = null, clicked = false) {
  if (!session || getState() === 'saving') return;
  const current = session;
  setState('saving');
  try {
    const stopped = current.stop();
    // Ask while the click on Stop still counts, or the browser refuses to prompt.
    if (clicked) await allowFolder().catch(() => false);
    const meta = await stopped;
    const edit = editFromSettings();
    await updateMeta(meta.id, { edit });
    titleInput.value = '';
    backToSetup();
    notice(reason);
    exporter.add(meta.id);
    await showLibrary();
    await edited({ ...meta, edit });
  } catch (err) {
    backToSetup();
    notice(`The recording could not be finished cleanly: ${err instanceof Error ? err.message : err}. Check the list below for what was kept.`);
    await showLibrary();
  }
}

$('stop').addEventListener('click', () => void finish(null, true));
$('pause').addEventListener('click', () => {
  if (!session) return;
  if (session.paused) session.resume();
  else session.pause();
  setState(session.paused ? 'paused' : 'recording');
  tick();
});

window.addEventListener('beforeunload', (e) => {
  if (getState() !== 'setup' || exporter.busy) e.preventDefault();
});

// ---------- Saved recordings ----------

const size = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${(b / 1e6).toFixed(1)} MB`);

function button(text: string, onClick: (b: HTMLButtonElement) => void) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = text;
  b.addEventListener('click', () => onClick(b));
  return b;
}

/** True if MP4s can be written now. Asks for folder access again if it lapsed. */
async function allowFolder() {
  const folder = await currentFolder();
  return !folder || hasAccess(folder, true);
}

async function showFolder() {
  $('folder').hidden = !canPickFolder();
  const folder = await currentFolder();
  for (const id of ['folder-name', 'summary-folder']) $(id).textContent = folder?.name ?? 'Downloads';
  $('folder').textContent = folder ? 'Change' : 'Choose folder';
}
$('folder').addEventListener('click', async () => {
  try {
    await pickFolder();
    await showFolder();
  } catch (err) {
    notice(`That folder could not be used. ${err instanceof Error ? err.message : ''}`);
  }
});

async function saveMp4(id: string) {
  notice(null);
  await allowFolder().catch(() => false);
  exporter.add(id);
  await showLibrary();
}

const edited = (meta: RecordingMeta) =>
  openEditor(meta, exporter, () => saveMp4(meta.id), () => void showLibrary())
    .catch((err) => notice(err instanceof Error ? err.message : String(err)));

function savedText(meta: RecordingMeta) {
  if (!meta.saved) return 'Not saved as an MP4 yet';
  const where = `Saved as ${meta.saved.name} in ${meta.saved.folder ?? 'Downloads'}`;
  const changed = meta.edit && JSON.stringify(meta.edit) !== JSON.stringify(meta.saved.edit);
  return changed ? `${where}. Your latest edits are not in it yet.` : where;
}

function row({ meta, bytes, interrupted }: RecordingEntry) {
  const li = document.createElement('li');
  li.dataset.id = meta.id;
  const info = document.createElement('div');
  info.className = 'info';
  const name = document.createElement('strong');
  name.textContent = meta.title;
  const details = document.createElement('span');
  details.className = 'hint';
  const when = new Date(meta.createdAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  details.textContent = [when, meta.durationMs === null ? null : clock(meta.durationMs), pictureSize(meta.saved), size(bytes)]
    .filter(Boolean).join(', ');
  const working = exporter.status(meta.id);
  const status = document.createElement('p');
  status.className = 'status';
  status.textContent = working ?? savedText(meta);
  info.append(name, details, status);
  const notes = interrupted
    ? ['The browser closed during this recording. Everything up to the last second or so was kept.', ...meta.notes]
    : meta.notes;
  for (const text of notes) {
    const p = document.createElement('p');
    p.className = 'note';
    p.textContent = text;
    info.append(p);
  }

  const actions = document.createElement('div');
  actions.className = 'row';
  const fail = (err: unknown) => notice(err instanceof Error ? err.message : String(err));
  actions.append(
    button('Open', () => void edited(meta)),
    working
      ? button('Cancel', () => {
          exporter.cancel(meta.id);
          void showLibrary();
        })
      : button('Save MP4', () => void saveMp4(meta.id)),
  );
  let armed = false;
  actions.append(
    button('Delete', async (b) => {
      if (!armed) {
        armed = true;
        b.textContent = meta.saved ? 'Delete originals? The MP4 stays' : 'Delete for good?';
        setTimeout(() => {
          armed = false;
          b.textContent = 'Delete';
        }, 4000);
        return;
      }
      b.disabled = true;
      exporter.cancel(meta.id);
      await deleteRecording(meta.id).catch(fail);
      await showLibrary();
    }),
  );
  li.append(info, actions);
  return li;
}

async function showLibrary() {
  const entries = await listRecordings();
  $('list').replaceChildren(...entries.map(row));
  $('empty').hidden = entries.length > 0;
  const free = await freeBytes();
  $('space').textContent =
    'The originals stay in this browser so you can edit again. Deleting one here frees its space and leaves the MP4 alone. Clearing the site data deletes them all.' +
    (free === null ? '' : ` The browser allows up to ${size(free)} more, if your disk has the room.`);
}

// ---------- Start ----------

// ---------- Pages ----------

function route() {
  const settings = location.hash === '#settings';
  document.body.dataset.page = settings ? 'settings' : 'record';
  for (const a of document.querySelectorAll('nav a'))
    if ((a.getAttribute('href') === '#settings') === settings) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  showSettings(settings, tracks.camera);
  const { resolution, background } = loadSettings();
  $('summary-resolution').textContent = resolution === 2160 ? '4K' : `${resolution}p`;
  $('summary-background').textContent = {
    none: '', blur: ' with a blurred background', color: ' with a plain background', image: ' with your background image',
  }[background.kind];
}
window.addEventListener('hashchange', () => {
  route();
  window.scrollTo(0, 0);
});

async function init() {
  route();
  const problem = supportProblem();
  if (problem) {
    notice(problem);
    $<HTMLButtonElement>('start').disabled = true;
    return;
  }
  void clearOldExports().catch(() => {});
  void clearUnusedImages().catch(() => {});
  await showFolder().catch(() => {});
  await showLibrary().catch((err) => notice(`Saved recordings could not be read. ${err}`));
  await Promise.all([useDevice('camera', pref('camera')), useDevice('mic', pref('mic'))]);
  await fillDevices();
}
void init();
