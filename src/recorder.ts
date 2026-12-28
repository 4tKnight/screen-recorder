import { appendChunk, closeFile, holdLock, openFile, saveMeta } from './storage';
import type { RecordingMeta } from './storage';
import { RESOLUTIONS } from './compose';
import type { Resolution } from './compose';

const CHUNK_MS = 1000;
const CAMERA_BITS = 1_500_000;
const AUDIO_BITS = 128_000;

function pickMime(candidates: string[]): string {
  return candidates.find((t) => MediaRecorder.isTypeSupported(t)) ?? '';
}
const extension = (mime: string) => (mime.startsWith('video/mp4') ? 'mp4' : 'webm');

export function supportProblem(): string | null {
  if (!window.isSecureContext) return 'Recording only works on localhost or an https:// address.';
  if (!navigator.mediaDevices?.getDisplayMedia)
    return 'This browser cannot record the screen. Use Chrome or Edge on a computer.';
  if (!window.MediaRecorder || !navigator.storage?.getDirectory || !navigator.locks)
    return 'This browser is missing features the recorder needs. Use an up-to-date Chrome or Edge.';
  return null;
}

/** Must be called directly from a click, before any other await. */
export function pickScreen(withAudio: boolean, resolution: Resolution): Promise<MediaStream> {
  const { width, height } = RESOLUTIONS[resolution];
  const options: Record<string, unknown> = {
    video: { width: { max: width }, height: { max: height }, frameRate: { ideal: 30, max: 30 } },
    audio: withAudio
      ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
      : false,
    systemAudio: withAudio ? 'include' : 'exclude',
    surfaceSwitching: 'include',
    selfBrowserSurface: 'exclude',
  };
  // Keep this page in front so the countdown is visible.
  const Controller = (window as unknown as { CaptureController?: new () => { setFocusBehavior(b: string): void } })
    .CaptureController;
  if (Controller) {
    const controller = new Controller();
    try {
      controller.setFocusBehavior('no-focus-change');
      options.controller = controller;
    } catch {
      // Older browsers: the shared tab simply comes to the front.
    }
  }
  return navigator.mediaDevices.getDisplayMedia(options as DisplayMediaStreamOptions);
}

interface TrackRecorder {
  recorder: MediaRecorder;
  file: string;
  startedAt: number;
  stopped: Promise<void>;
}

export interface SessionInput {
  title: string;
  resolution: Resolution;
  screen: MediaStream;
  camera: MediaStreamTrack | null;
  mic: MediaStreamTrack | null;
}

export interface SessionEvents {
  /** Something went wrong but recording goes on. */
  onWarning(message: string): void;
  /** The recording ended by itself (sharing stopped, disk full). */
  onEnded(reason: string | null): void;
}

export class RecordingSession {
  meta!: RecordingMeta;
  private tracks: TrackRecorder[] = [];
  private audio!: AudioContext;
  private releaseLock: () => void = () => {};
  private activeMs = 0;
  private resumedAt: number | null = null;
  private stopping: Promise<RecordingMeta> | null = null;

  constructor(
    private input: SessionInput,
    private events: SessionEvents,
  ) {}

  get elapsedMs() {
    return this.activeMs + (this.resumedAt === null ? 0 : performance.now() - this.resumedAt);
  }
  get paused() {
    return this.resumedAt === null;
  }

  async start() {
    const { screen, camera, mic, title, resolution } = this.input;
    const screenMime = pickMime([
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/mp4',
    ]);
    // VP8 costs less CPU, which matters with two encoders running at once.
    const cameraMime = pickMime(['video/webm;codecs=vp8,opus', 'video/mp4']);
    const id = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    this.meta = {
      id,
      title,
      resolution,
      createdAt: Date.now(),
      status: 'recording',
      durationMs: null,
      screen: { file: `screen.${extension(screenMime)}`, mimeType: screenMime },
      camera: camera ? { file: `camera.${extension(cameraMime)}`, mimeType: cameraMime } : null,
      cameraOffsetMs: 0,
      notes: [],
    };

    try {
      this.releaseLock = await holdLock(id);
      await openFile(id, this.meta.screen.file);
      if (this.meta.camera) await openFile(id, this.meta.camera.file);
      await saveMeta(this.meta);

      const screenVideo = screen.getVideoTracks()[0];
      const ended = () => screenVideo.readyState === 'ended';
      if (ended()) throw new Error('Screen sharing was stopped.');

      const mixed = await this.mixAudio(mic, screen.getAudioTracks()[0] ?? null);
      const screenRec = this.makeRecorder([screenVideo, mixed], this.meta.screen, RESOLUTIONS[resolution].recordBits);
      this.tracks.push(screenRec);
      // The camera file carries the mic too, so it can be re-aligned by sound if ever needed.
      if (camera && this.meta.camera) {
        const own = mic ? [camera, mic.clone()] : [camera];
        this.tracks.push(this.makeRecorder(own, this.meta.camera, CAMERA_BITS));
      }

      await Promise.all(
        this.tracks.map(
          (t) =>
            new Promise<void>((resolve, reject) => {
              t.recorder.addEventListener('start', () => {
                t.startedAt = performance.now();
                resolve();
              }, { once: true });
              t.recorder.addEventListener('error', () => reject(new Error('The recorder could not start.')), { once: true });
              t.recorder.start(CHUNK_MS);
            }),
        ),
      );
      this.resumedAt = screenRec.startedAt;
      if (this.tracks[1]) {
        this.meta.cameraOffsetMs = this.tracks[1].startedAt - screenRec.startedAt;
        await saveMeta(this.meta);
      }

      screenVideo.addEventListener('ended', () => this.endedBySelf(null));
      if (ended()) this.endedBySelf(null);
      camera?.addEventListener('ended', () =>
        this.warn('The camera disconnected. Screen and sound are still recording.'));
      mic?.addEventListener('ended', () =>
        this.warn('The microphone disconnected. Your voice is no longer being recorded.'));
    } catch (err) {
      this.release();
      throw err;
    }
  }

  private async mixAudio(mic: MediaStreamTrack | null, system: MediaStreamTrack | null) {
    this.audio = new AudioContext({ sampleRate: 48000 });
    const out = this.audio.createMediaStreamDestination();
    // Constant silence keeps the audio track, and so the timeline, running even
    // when there is no mic and nothing on screen changes.
    const silence = this.audio.createConstantSource();
    const mute = this.audio.createGain();
    mute.gain.value = 0;
    silence.connect(mute).connect(out);
    silence.start();
    for (const track of [mic, system])
      if (track) this.audio.createMediaStreamSource(new MediaStream([track])).connect(out);
    await this.audio.resume();
    this.audio.onstatechange = () => {
      if (this.audio.state !== 'running' && this.audio.state !== 'closed') void this.audio.resume();
    };
    return out.stream.getAudioTracks()[0];
  }

  private makeRecorder(
    tracks: MediaStreamTrack[],
    target: { file: string; mimeType: string },
    videoBitsPerSecond: number,
  ): TrackRecorder {
    const recorder = new MediaRecorder(new MediaStream(tracks), {
      mimeType: target.mimeType || undefined,
      videoBitsPerSecond,
      audioBitsPerSecond: AUDIO_BITS,
    });
    recorder.addEventListener('dataavailable', (e) => {
      if (e.data.size)
        appendChunk(this.meta.id, target.file, e.data).catch((err: Error) =>
          this.endedBySelf(`Recording stopped because it could not be saved: ${err.message}. Everything up to that point was kept.`));
    });
    recorder.addEventListener('error', () =>
      this.endedBySelf('Recording stopped because the browser hit an encoding error. Everything up to that point was kept.'));
    const stopped = new Promise<void>((resolve) =>
      recorder.addEventListener('stop', () => resolve(), { once: true }));
    return { recorder, file: target.file, startedAt: 0, stopped };
  }

  private warn(message: string) {
    if (this.stopping) return;
    this.meta.notes.push(message);
    this.events.onWarning(message);
  }

  private endedBySelf(reason: string | null) {
    if (this.stopping) return;
    if (reason) this.meta.notes.push(reason);
    this.events.onEnded(reason);
  }

  pause() {
    if (this.resumedAt === null || this.stopping) return;
    for (const t of this.tracks) if (t.recorder.state === 'recording') t.recorder.pause();
    this.activeMs += performance.now() - this.resumedAt;
    this.resumedAt = null;
  }

  resume() {
    if (this.resumedAt !== null || this.stopping) return;
    for (const t of this.tracks) if (t.recorder.state === 'paused') t.recorder.resume();
    this.resumedAt = performance.now();
  }

  stop(): Promise<RecordingMeta> {
    return (this.stopping ??= this.finish());
  }

  private async finish() {
    this.activeMs = this.elapsedMs;
    this.resumedAt = null;
    try {
      for (const t of this.tracks) if (t.recorder.state !== 'inactive') t.recorder.stop();
      await Promise.all(this.tracks.map((t) => t.stopped));
      // Queued after the final chunk, so these resolve once everything is on disk.
      for (const t of this.tracks) await closeFile(this.meta.id, t.file);
      this.meta.status = 'done';
      this.meta.durationMs = Math.round(this.activeMs);
      await saveMeta(this.meta);
      return this.meta;
    } finally {
      this.release();
    }
  }

  private release() {
    for (const t of this.tracks) for (const track of t.recorder.stream.getAudioTracks()) track.stop();
    for (const track of this.input.screen.getTracks()) track.stop();
    if (this.audio && this.audio.state !== 'closed') void this.audio.close();
    void Promise.allSettled(
      this.meta.status === 'done'
        ? []
        : [this.meta.screen, this.meta.camera].map((f) => f && closeFile(this.meta.id, f.file)),
    ).then(() => this.releaseLock());
  }
}
