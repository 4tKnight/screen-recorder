import ExportWorker from './export.worker?worker';
import type { ExportReply, ExportRequest } from './export.worker';
import { defaultEdit } from './compose';
import { imageFile } from './images';
import { currentFolder, hasAccess } from './folder';
import { downloadFile, exportsDir, getTrackFile, readMeta, updateMeta } from './storage';

interface Job {
  id: string;
  progress: number;
  cancelled: boolean;
  worker: Worker | null;
}

export interface ExporterEvents {
  /** Progress text for a recording changed. */
  onProgress(id: string): void;
  /** A job left the queue, with a message if it needs the user's attention. */
  onSettled(id: string, problem: string | null): void;
}

export class Exporter {
  private queue: Job[] = [];
  private running = false;
  private paused = false;
  constructor(private events: ExporterEvents) {}

  get busy() {
    return this.queue.length > 0;
  }
  status(id: string): string | null {
    const job = this.queue.find((j) => j.id === id);
    if (!job) return null;
    return job.worker ? `Saving MP4: ${Math.floor(job.progress * 100)}%` : 'Waiting to save MP4';
  }

  /** Recording comes first: encoding at the same time could make it drop frames. */
  setPaused(paused: boolean) {
    this.paused = paused;
    for (const j of this.queue) this.send(j, { type: paused ? 'pause' : 'resume' });
    if (!paused) void this.pump();
  }

  /** Starts over with the latest edit if this recording is already queued. */
  add(id: string) {
    this.cancel(id);
    this.queue.push({ id, progress: 0, cancelled: false, worker: null });
    this.events.onProgress(id);
    void this.pump();
  }

  cancel(id: string) {
    for (const job of this.queue.filter((j) => j.id === id)) {
      job.cancelled = true;
      this.send(job, { type: 'cancel' });
    }
    // A running job is replaced at once in the list and cleans up in the background.
    this.queue = this.queue.filter((j) => j.id !== id);
  }

  private send(job: Job, msg: ExportRequest) {
    job.worker?.postMessage(msg);
  }

  private async pump() {
    if (this.running || this.paused) return;
    const job = this.queue[0];
    if (!job) return;
    this.running = true;
    let problem: string | null = null;
    try {
      await this.run(job);
    } catch (err) {
      problem = err instanceof Error ? err.message : String(err);
    }
    job.worker?.terminate();
    job.worker = null;
    this.running = false;
    if (!job.cancelled) {
      this.queue = this.queue.filter((j) => j !== job);
      this.events.onSettled(job.id, problem);
    }
    void this.pump();
  }

  private async run(job: Job) {
    const meta = await readMeta(job.id);
    const folder = await currentFolder();
    if (folder && !(await hasAccess(folder, false)))
      throw new Error(`The browser needs your permission to save to “${folder.name}”. Press Save MP4 to allow it.`);
    const edit = meta.edit ?? defaultEdit();
    const screen = await getTrackFile(job.id, meta.screen.file);
    const camera = meta.camera ? await getTrackFile(job.id, meta.camera.file) : null;
    const image = edit.background?.kind === 'image' ? await imageFile(edit.background.imageId) : null;
    const dir = folder ?? (await exportsDir());
    if (job.cancelled) return;

    const worker = (job.worker = new ExportWorker());
    const reply = await new Promise<Exclude<ExportReply, { type: 'progress' }>>((resolve, reject) => {
      worker.onmessage = (e: MessageEvent<ExportReply>) => {
        if (e.data.type !== 'progress') return resolve(e.data);
        job.progress = e.data.value;
        if (!job.cancelled) this.events.onProgress(job.id);
      };
      worker.onerror = (e) => reject(new Error(e.message || 'The MP4 converter stopped working.'));
      this.send(job, {
        type: 'start',
        job: {
          screen,
          camera,
          cameraOffset: meta.cameraOffsetMs / 1000,
          edit,
          resolution: meta.resolution,
          image,
          dir,
          // Characters Windows or macOS refuse, and leading or trailing dots.
          baseName: meta.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').replace(/^\.+|[. ]+$/g, '') || 'Lesson',
          previous: folder && meta.saved?.folder === folder.name ? meta.saved : null,
        },
      });
      if (this.paused) this.send(job, { type: 'pause' });
    });
    if (reply.type === 'cancelled') return;
    if (reply.type === 'error') throw new Error(`The MP4 could not be saved. ${reply.message}`);
    if (!folder) downloadFile(await (await dir.getFileHandle(reply.file.name)).getFile(), reply.file.name);
    if (job.cancelled) return; // Finished just as it was replaced or deleted.
    await updateMeta(job.id, { saved: { ...reply.file, folder: folder?.name ?? null, edit } });
  }
}
