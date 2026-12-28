import { FilesetResolver, ImageSegmenter } from '@mediapipe/tasks-vision';
import { blurPixels } from './blur';
import type { Picture, Quality } from './compose';

export type Backdrop =
  /** 0..1, light to strong. */
  | { kind: 'blur'; amount: number }
  | { kind: 'color'; color: string }
  | { kind: 'image'; id: string; image: ImageBitmap };

const layer = () => new OffscreenCanvas(1, 1).getContext('2d')!;
function resize(ctx: OffscreenCanvasRenderingContext2D, w: number, h: number) {
  if (ctx.canvas.width === w && ctx.canvas.height === h) return;
  ctx.canvas.width = w;
  ctx.canvas.height = h;
}

/** Finds the person in camera frames and draws them over something else. */
export class Cutout {
  private out = layer();
  private person = layer();
  /** The camera frame. Safari ignores masks when it draws a video frame directly, showing the room. */
  private copy = layer();
  private mask = layer();
  private small = layer();
  private input = layer();
  private pixels = new ImageData(1, 1);
  private edge = new Float32Array(1);
  private previous: Float32Array | null = null;
  private clock = 0;
  private lastTime = -1;
  private lastKey = '';
  private skipped = false;

  private constructor(
    private segmenter: ImageSegmenter,
    /** The detailed model's first mask is the background, the fast model's is the person. */
    private inverted: boolean,
  ) {}

  static async create(quality: Quality) {
    // A full address: the dev server refuses to import scripts by path from public/.
    const base = new URL(`${import.meta.env.BASE_URL}mediapipe`, self.location.origin).href;
    // Pages load the engine with a script tag, workers with import(): each needs its own build.
    const files = await FilesetResolver.forVisionTasks(base, typeof document === 'undefined');
    const load = (delegate: 'GPU' | 'CPU') =>
      ImageSegmenter.createFromOptions(files, {
        baseOptions: { modelAssetPath: `${base}/${quality}.tflite`, delegate },
        canvas: new OffscreenCanvas(1, 1),
        runningMode: 'VIDEO',
        outputConfidenceMasks: true,
        outputCategoryMask: false,
      });
    // The small model is quicker without the trip to the graphics card.
    const segmenter = quality === 'fast' ? await load('CPU') : await load('GPU').catch(() => load('CPU'));
    return new Cutout(segmenter, quality === 'detailed');
  }

  /** `time` identifies the camera frame, in seconds. Repeats of a frame cost nothing. */
  draw(frame: Picture, time: number, width: number, height: number, back: Backdrop): Picture {
    const key = `${time}|${width}|${height}|${back.kind === 'blur' ? back.amount : back.kind === 'color' ? back.color : back.id}`;
    if (key !== this.lastKey) {
      this.lastKey = key;
      resize(this.copy, width, height);
      frame.draw(this.copy, 0, 0, frame.width, frame.height, 0, 0, width, height);
      this.follow(frame, time);
      this.paint(width, height, back);
    }
    const { canvas } = this.out;
    return { width, height, draw: (ctx, ...a) => ctx.drawImage(canvas, ...a) };
  }

  private follow(frame: Picture, time: number) {
    if (time === this.lastTime) return;
    const jumped = time < this.lastTime || time - this.lastTime > 0.5;
    this.lastTime = time;
    if (jumped) this.previous = null;
    // Finding the person on every second frame halves the work.
    this.skipped = !this.skipped && !!this.previous;
    if (!this.skipped) this.updateMask(frame);
  }

  private paint(width: number, height: number, back: Backdrop) {
    const { out, person, small } = this;
    const room = this.copy.canvas;
    resize(out, width, height);
    resize(person, width, height);

    person.globalCompositeOperation = 'copy';
    person.imageSmoothingQuality = 'high';
    person.drawImage(this.mask.canvas, 0, 0, width, height);
    person.globalCompositeOperation = 'source-in';
    person.drawImage(room, 0, 0);

    if (back.kind === 'color') {
      out.fillStyle = back.color;
      out.fillRect(0, 0, width, height);
    } else if (back.kind === 'image') {
      const { image } = back;
      const k = Math.max(width / image.width, height / image.height);
      const [w, h] = [image.width * k, image.height * k];
      out.imageSmoothingQuality = 'high';
      out.drawImage(image, (width - w) / 2, (height - h) / 2, w, h);
    } else {
      // Blurring a small copy looks the same and costs far less.
      const h = 180;
      const w = Math.round((width / height) * h);
      resize(small, w, h);
      small.drawImage(room, 0, 0, w, h);
      const pixels = small.getImageData(0, 0, w, h);
      blurPixels(pixels, 1.5 + back.amount * 14);
      small.putImageData(pixels, 0, 0);
      out.drawImage(small.canvas, 0, 0, width, height);
    }
    out.drawImage(person.canvas, 0, 0);
  }

  private updateMask(frame: Picture) {
    const w = 512; // Twice what the models look at.
    const h = Math.round((frame.height / frame.width) * w);
    resize(this.input, w, h);
    frame.draw(this.input, 0, 0, frame.width, frame.height, 0, 0, w, h);
    this.clock += 33;
    this.segmenter.segmentForVideo(this.input.canvas as unknown as HTMLCanvasElement, this.clock, (result) => {
      const m = result.confidenceMasks![0];
      const values = m.getAsFloat32Array();
      if (this.pixels.width !== m.width || this.pixels.height !== m.height) {
        this.pixels = new ImageData(m.width, m.height);
        this.edge = new Float32Array(values.length);
        this.previous = null;
      }
      resize(this.mask, m.width, m.height);
      const old = this.previous;
      const next = old ?? new Float32Array(values.length);
      const { data } = this.pixels;
      for (let i = 0; i < values.length; i++) {
        const v = this.inverted ? 1 - values[i] : values[i];
        // Follow big changes at once, but smooth out small ones that would flicker.
        const s = old ? old[i] + (v - old[i]) * Math.min(1, 0.35 + Math.abs(v - old[i]) * 1.5) : v;
        next[i] = s;
        const e = Math.min(1, Math.max(0, (s - 0.25) / 0.5));
        this.edge[i] = e * e * (3 - 2 * e) * 255;
      }
      this.soften(data, m.width, m.height);
      this.previous = next;
      this.mask.putImageData(this.pixels, 0, 0);
    });
  }

  /** Averages each point with its neighbours, to hide the coarse steps of the mask. */
  private soften(data: Uint8ClampedArray, w: number, h: number) {
    const { edge } = this;
    for (let y = 0; y < h; y++) {
      const up = (y ? y - 1 : 0) * w;
      const mid = y * w;
      const down = (y < h - 1 ? y + 1 : y) * w;
      for (let x = 0; x < w; x++) {
        const l = x ? x - 1 : 0;
        const r = x < w - 1 ? x + 1 : x;
        data[(mid + x) * 4 + 3] =
          (edge[up + l] + edge[up + r] + edge[down + l] + edge[down + r] +
            2 * (edge[up + x] + edge[down + x] + edge[mid + l] + edge[mid + r]) + 4 * edge[mid + x]) / 16;
      }
    }
  }

  close() {
    this.segmenter.close();
  }
}
