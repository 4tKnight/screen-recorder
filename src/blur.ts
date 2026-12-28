// A Gaussian-style blur in plain code. The canvas has a built-in one (ctx.filter), but Safari
// lacks it and ignores it without an error, which would leave the room in plain view.

/** Three box widths that together come close to a Gaussian of this strength. */
function boxes(sigma: number) {
  const ideal = Math.sqrt(4 * sigma * sigma + 1);
  let low = Math.floor(ideal);
  if (low % 2 === 0) low--;
  const lows = Math.round((12 * sigma * sigma - 3 * low * low - 12 * low - 9) / (-4 * low - 4));
  return [0, 1, 2].map((i) => ((i < lows ? low : low + 2) - 1) / 2);
}

/** One averaging pass over `lines` rows of `length` pixels, repeating the edge pixels outward. */
function pass(from: Uint8ClampedArray, to: Uint8ClampedArray, length: number, lines: number, step: number, lineStep: number, radius: number) {
  const scale = 1 / (radius * 2 + 1);
  const last = length - 1;
  for (let line = 0; line < lines; line++)
    for (let c = 0; c < 3; c++) {
      const start = line * lineStep + c;
      let sum = 0;
      for (let i = -radius; i <= radius; i++) sum += from[start + Math.min(last, Math.max(0, i)) * step];
      for (let i = 0; i < length; i++) {
        to[start + i * step] = sum * scale;
        sum += from[start + Math.min(last, i + radius + 1) * step] - from[start + Math.max(0, i - radius) * step];
      }
    }
}

/** Blurs an opaque picture in place. */
export function blurPixels({ data, width, height }: ImageData, sigma: number) {
  const spare = new Uint8ClampedArray(data.length);
  for (const radius of boxes(sigma)) {
    pass(data, spare, width, height, 4, width * 4, radius);
    pass(spare, data, height, width, width * 4, 4, radius);
  }
}
