// Turns the screen and camera recordings into one MP4, off the main thread so it
// keeps going at full speed while the tab is hidden.
import {
  ALL_FORMATS, AudioSample, AudioSampleSink, AudioSampleSource, BlobSource, canEncodeAudio,
  CanvasSource, Input, Mp4OutputFormat, Output, StreamTarget, VideoSampleSink,
} from 'mediabunny';
import type { InputAudioTrack, InputVideoTrack, StreamTargetChunk, VideoSample } from 'mediabunny';
import { cameraSize, compose, MP4_AUDIO_BITS, mp4VideoBits, outputSize } from './compose';
import type { Edit, Picture, Resolution } from './compose';

import { Cutout } from './cutout';
import type { Backdrop } from './cutout';

export interface SavedFile {
  name: string;
  size: number;
  lastModified: number;
  /** Picture size. Missing on MP4s saved before it was kept. */
  width?: number;
  height?: number;
}
export interface ExportJob {
  screen: File;
  camera: File | null;
  cameraOffset: number;
  edit: Edit;
  resolution?: Resolution;
  /** The background picture, if the edit uses one. */
  image: File | null;
  dir: FileSystemDirectoryHandle;
  /** File name without extension. */
  baseName: string;
  /** Our own earlier export, replaced only if nobody has touched it since. */
  previous: SavedFile | null;
}
export type ExportRequest = { type: 'start'; job: ExportJob } | { type: 'pause' | 'resume' | 'cancel' };
export type ExportReply =
  | { type: 'progress'; value: number }
  | { type: 'done'; file: SavedFile }
  | { type: 'cancelled' }
  | { type: 'error'; message: string };

const FPS = 30;
const scope = self as unknown as {
  onmessage: ((e: MessageEvent<ExportRequest>) => void) | null;
  postMessage(msg: ExportReply): void;
};

class Cancelled extends Error {}
let cancelled = false;
let paused = false;
let wake = () => {};
async function gate() {
  while (paused && !cancelled) await new Promise<void>((r) => (wake = r));
  if (cancelled) throw new Cancelled();
}

const picture = (s: VideoSample): Picture => ({
  width: s.displayWidth,
  height: s.displayHeight,
  draw: (ctx, ...a) => s.draw(ctx, ...a),
});

/** Steps through a track, holding the frame on show at a given time. */
class FrameCursor {
  private current: VideoSample | null = null;
  private next: VideoSample | null = null;
  private frames: AsyncGenerator<VideoSample, void, unknown>;
  private started = false;

  constructor(track: InputVideoTrack, from: number, private holdLast: boolean) {
    this.frames = new VideoSampleSink(track).samples(Math.max(0, from));
  }
  private async pull() {
    const r = await this.frames.next();
    this.next = r.done ? null : r.value;
  }
  /** Start time of the frame last returned. */
  time = -1;
  private show(s: VideoSample) {
    this.time = s.timestamp;
    return picture(s);
  }
  async at(t: number): Promise<Picture | null> {
    if (!this.started) {
      this.started = true;
      await this.pull();
    }
    while (this.next && this.next.timestamp <= t + 1e-4) {
      this.current?.close();
      this.current = this.next;
      await this.pull();
    }
    if (this.current) {
      // Unplugged camera: do not leave a frozen face on screen.
      return !this.holdLast && !this.next && t > this.current.timestamp + 1 ? null : this.show(this.current);
    }
    return this.next && this.next.timestamp < t + 0.5 ? this.show(this.next) : null;
  }
  async close() {
    this.current?.close();
    this.next?.close();
    await this.frames.return();
  }
}

/** Copies sound from `from` for `total` frames, filling holes with silence. */
class AudioCopier {
  private written = 0;
  private samples: AsyncGenerator<AudioSample, void, unknown>;
  private ended = false;

  constructor(
    track: InputAudioTrack,
    private source: AudioSampleSource,
    private rate: number,
    private from: number,
    private total: number,
  ) {
    this.samples = new AudioSampleSink(track).samples(from);
  }

  private async write(left: Float32Array, right: Float32Array) {
    const n = Math.min(left.length, this.total - this.written);
    if (n <= 0) return;
    const data = new Float32Array(n * 2);
    data.set(left.subarray(0, n), 0);
    data.set(right.subarray(0, n), n);
    const sample = new AudioSample({
      data, format: 'f32-planar', numberOfChannels: 2, sampleRate: this.rate, timestamp: this.written / this.rate,
    });
    await this.source.add(sample);
    sample.close();
    this.written += n;
  }
  private async silence(frames: number) {
    const block = new Float32Array(this.rate);
    for (let left = frames; left > 0; left -= block.length) {
      const part = block.subarray(0, Math.min(left, block.length));
      await this.write(part, part);
    }
  }

  async upTo(seconds: number) {
    const goal = Math.min(this.total, Math.ceil(seconds * this.rate));
    while (!this.ended && this.written < goal) {
      const r = await this.samples.next();
      if (r.done) {
        this.ended = true;
        break;
      }
      const s = r.value;
      const n = s.numberOfFrames;
      const channel = (planeIndex: number) => {
        const out = new Float32Array(n);
        s.copyTo(out, { planeIndex, format: 'f32-planar' });
        return out;
      };
      const left = channel(0);
      const right = s.numberOfChannels > 1 ? channel(1) : left;
      // Timestamps jitter by a few ms, and following that would click, so samples are
      // joined end to end and only a real slip from the clock is corrected.
      const slip = Math.round((s.timestamp - this.from) * this.rate) - this.written;
      s.close();
      let skip = 0;
      if (this.written === 0 || Math.abs(slip) > this.rate * 0.04) {
        if (slip > 0) await this.silence(slip);
        else skip = Math.min(n, -slip);
      }
      await this.write(left.subarray(skip), right.subarray(skip));
    }
    if (this.ended && this.written < goal) await this.silence(goal - this.written);
  }
  async close() {
    await this.samples.return();
  }
}

async function exists(dir: FileSystemDirectoryHandle, name: string): Promise<File | null> {
  try {
    return await (await dir.getFileHandle(name)).getFile();
  } catch (err) {
    if (err instanceof DOMException && err.name === 'NotFoundError') return null;
    if (err instanceof DOMException && err.name === 'TypeMismatchError') return new File([], name);
    throw err;
  }
}

/** Never overwrites anything except our own untouched earlier export. */
async function chooseName(job: ExportJob) {
  if (job.previous) {
    const f = await exists(job.dir, job.previous.name);
    if (f && f.size === job.previous.size && f.lastModified === job.previous.lastModified)
      return { name: job.previous.name, isNew: false };
  }
  for (let i = 1; ; i++) {
    const name = `${job.baseName}${i > 1 ? ` (${i})` : ''}.mp4`;
    if (!(await exists(job.dir, name))) return { name, isNew: true };
  }
}

/** Fails rather than falling back: the real room must never show by surprise. */
async function openBackdrop(job: ExportJob): Promise<{ cutout: Cutout; back: Backdrop } | null> {
  const b = job.edit.background;
  if (!b || b.kind === 'none') return null;
  if (b.kind === 'image' && !job.image) throw new Error('Its background image is missing. Open it and choose another.');
  const back: Backdrop = b.kind === 'image' ? { kind: 'image', id: b.imageId, image: await createImageBitmap(job.image!) } : b;
  try {
    return { cutout: await Cutout.create(job.edit.cutout ?? 'detailed'), back };
  } catch (err) {
    console.warn(err);
    throw new Error('The background effect could not be loaded. Try again, or open the recording and turn it off.');
  }
}

async function run(job: ExportJob): Promise<SavedFile> {
  const inputs: Input[] = [];
  const closers: (() => Promise<unknown>)[] = [];
  const openInput = (file: File) => {
    const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
    inputs.push(input);
    return input;
  };
  let output: Output | null = null;
  let writable: FileSystemWritableFileStream | null = null;
  let created: string | null = null;
  let finished = false;

  try {
    const screenInput = openInput(job.screen);
    const screenTrack = await screenInput.getPrimaryVideoTrack();
    if (!screenTrack) throw new Error('The recording has no video in it.');
    const audioTrack = await screenInput.getPrimaryAudioTrack();
    const cameraTrack = job.camera
      ? await openInput(job.camera).getPrimaryVideoTrack().catch(() => null)
      : null;

    const end = Math.min(job.edit.trimEnd ?? Infinity, await screenInput.computeDuration());
    const start = Math.min(job.edit.trimStart, end);
    const frames = Math.round((end - start) * FPS);
    if (frames < 1) throw new Error('There is nothing left after trimming.');

    const { width, height } = outputSize(await screenTrack.getDisplayWidth(), await screenTrack.getDisplayHeight(), job.resolution);
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d', { alpha: false })!;

    const effect = cameraTrack ? await openBackdrop(job) : null;
    if (effect) closers.push(async () => effect.cutout.close());

    const target = await chooseName(job);
    const handle = await job.dir.getFileHandle(target.name, { create: true });
    if (target.isNew) created = target.name;
    // The real file is only replaced when this stream closes, so a failed export
    // never damages an earlier one.
    writable = await handle.createWritable();
    const sink = writable;
    output = new Output({
      // Puts the index first, so the video starts quickly when streamed from an LMS.
      format: new Mp4OutputFormat({ fastStart: 'reserve' }),
      target: new StreamTarget(
        new WritableStream<StreamTargetChunk>({ write: (chunk) => sink.write(chunk) }),
        { chunked: true, chunkSize: 4 * 1024 * 1024 },
      ),
    });
    const video = new CanvasSource(canvas, {
      codec: 'avc',
      bitrate: mp4VideoBits(width, height),
      keyFrameInterval: 2,
    });
    output.addVideoTrack(video, { frameRate: FPS, maximumPacketCount: frames + 10 });

    let audio: AudioCopier | null = null;
    if (audioTrack) {
      const rate = await audioTrack.getSampleRate();
      const bitrate = MP4_AUDIO_BITS;
      const aac = await canEncodeAudio('aac', { numberOfChannels: 2, sampleRate: rate, bitrate });
      const source = new AudioSampleSource({ codec: aac ? 'aac' : 'opus', bitrate });
      const total = Math.round((frames / FPS) * rate);
      output.addAudioTrack(source, { maximumPacketCount: Math.ceil((total / 480) * 1.33) + 100 });
      audio = new AudioCopier(audioTrack, source, rate, start, total);
      const copier = audio;
      closers.push(() => copier.close());
    }
    await output.start();

    const screen = new FrameCursor(screenTrack, start, true);
    closers.push(() => screen.close());
    const camera = cameraTrack && new FrameCursor(cameraTrack, start - job.cameraOffset, false);
    if (camera) closers.push(() => camera.close());

    let reported = 0;
    for (let i = 0; i < frames; i++) {
      await gate();
      const t = start + i / FPS;
      const s = await screen.at(t);
      let c = camera ? await camera.at(t - job.cameraOffset) : null;
      const size = c && effect ? cameraSize(job.edit, t, width, height, c) : null;
      if (c && camera && effect && size) c = effect.cutout.draw(c, camera.time, size.width, size.height, effect.back);
      compose(ctx, width, height, job.edit, t, s, c);
      await video.add(i / FPS, 1 / FPS);
      if (audio && i % 15 === 0) await audio.upTo(i / FPS + 1);
      const now = performance.now();
      if (now - reported > 250) {
        reported = now;
        scope.postMessage({ type: 'progress', value: i / frames });
      }
    }
    await audio?.upTo(Infinity);
    await gate();
    await output.finalize();
    await writable.close();
    finished = true;
    const file = await handle.getFile();
    return { name: target.name, size: file.size, lastModified: file.lastModified, width, height };
  } finally {
    if (!finished) {
      if (output && output.state !== 'finalized') await output.cancel().catch(() => {});
      await writable?.abort().catch(() => {});
      if (created) await job.dir.removeEntry(created).catch(() => {});
    }
    for (const close of closers) await close().catch(() => {});
    for (const input of inputs) input.dispose();
  }
}

function explain(err: unknown) {
  const name = err instanceof DOMException ? err.name : '';
  if (name === 'QuotaExceededError') return 'There is not enough disk space for the MP4.';
  if (name === 'NotFoundError') return 'The folder could not be found. Choose it again.';
  if (name === 'NotAllowedError') return 'The browser no longer has access to the folder. Choose it again.';
  return err instanceof Error ? err.message : String(err);
}

scope.onmessage = async ({ data }) => {
  if (data.type === 'start') {
    try {
      scope.postMessage({ type: 'done', file: await run(data.job) });
    } catch (err) {
      if (err instanceof Cancelled) scope.postMessage({ type: 'cancelled' });
      else scope.postMessage({ type: 'error', message: explain(err) });
    }
    return;
  }
  if (data.type === 'cancel') cancelled = true;
  else paused = data.type === 'pause';
  wake();
};
