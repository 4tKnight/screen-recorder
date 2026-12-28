import { FilesetResolver, ImageSegmenter } from '@mediapipe/tasks-vision';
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
  private mask = layer();
  private small = layer();
  private input = layer();
  private pixels = new ImageData(1, 1);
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
      this.follow(frame, time);
      this.paint(frame, width, height, back);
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

  private paint(frame: Picture, width: number, height: number, back: Backdrop) {
    const { out, person, small } = this;
    resize(out, width, height);
    resize(person, width, height);
    const whole = [0, 0, frame.width, frame.height] as const;

    person.globalCompositeOperation = 'copy';
    person.imageSmoothingQuality = 'high';
    person.filter = `blur(${height / 360}px)`; // Hides the coarse steps of the mask.
    person.drawImage(this.mask.canvas, 0, 0, width, height);
    person.filter = 'none';
    person.globalCompositeOperation = 'source-in';
    frame.draw(person, ...whole, 0, 0, width, height);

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
      const radius = 1.5 + back.amount * 14;
      const edge = radius * 2; // Drawn oversize so the blur does not fade out at the sides.
      resize(small, w, h);
      small.filter = `blur(${radius}px)`;
      frame.draw(small, ...whole, -edge, -edge, w + edge * 2, h + edge * 2);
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
        data[i * 4 + 3] = e * e * (3 - 2 * e) * 255;
      }
      this.previous = next;
      this.mask.putImageData(this.pixels, 0, 0);
    });
  }

  close() {
    this.segmenter.close();
  }
}
