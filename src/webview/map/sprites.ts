import type { CanvasKit, Image } from "canvaskit-wasm";

/**
 * CanvasKit ships without fonts, so everything with text is drawn by a 2D canvas, which has the system fonts,
 * and kept as an image made for the exact zoom it is shown at.
 */
export interface Sprite { image: Image; width: number; height: number; /** Device pixels per map unit it was made for. */ scale: number }
interface Entry extends Sprite { signature: string }

/** Most pixels to keep, about 100 MB. One screen of cards needs far less. */
const MAX_PIXELS = 24_000_000;
/** Making images may take this long per frame. Old images are stretched for a moment rather than missing a frame. */
const BUDGET_MS = { moving: 4, still: 8 };
/** During a zoom, images this far from their right size are good enough. */
const STRETCH = 1.6;

export class Sprites {
  /** In order of last use, oldest first. */
  private readonly entries = new Map<string, Entry>();
  private readonly pen: CanvasRenderingContext2D;
  private pixels = 0;
  private nearly = false;
  /** Time left this frame for making images. Only that is counted, or a slow computer would never get to it. */
  private budget = 0;
  /** True when this frame made do with an old or missing image. */
  behind = false;

  constructor(private readonly ck: CanvasKit) {
    const pen = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    if (!pen) throw new Error("This window cannot draw text for the map.");
    this.pen = pen;
  }

  /**
   * `exact` is for when nothing is moving: more time goes to making images sharp. A few hundred of them take several frames.
   * `nearly` keeps images that are close to their right size, for when that size is about to change again.
   */
  startFrame(exact: boolean, nearly: boolean): void {
    this.nearly = nearly;
    this.behind = false;
    // With nothing to show yet, one slow frame is better than cards that fill in one by one.
    this.budget = this.entries.size === 0 ? Infinity : exact ? BUDGET_MS.still : BUDGET_MS.moving;
  }

  endFrame(): void {
    for (const [key, entry] of this.entries) {
      if (this.pixels <= MAX_PIXELS) break;
      this.drop(key, entry);
    }
  }

  /**
   * An image `width` by `height` map units, drawn by `draw` in those units at `scale` device pixels each.
   * `signature` holds everything the drawing depends on besides its size. `always` makes it at once whatever it costs.
   */
  get(
    key: string, signature: string, width: number, height: number, scale: number, draw: (pen: CanvasRenderingContext2D) => void,
    always = false,
  ): Sprite | null {
    const late = () => !always && this.budget <= 0;
    const old = this.entries.get(key);
    if (old) {
      this.entries.delete(key);
      this.entries.set(key, old);
      const ratio = scale / old.scale;
      if (old.signature === signature && (ratio === 1 || (this.nearly && !always && ratio < STRETCH && ratio > 1 / STRETCH))) return old;
      if (late()) {
        this.behind = true;
        return old;
      }
      this.drop(key, old);
    } else if (late()) {
      this.behind = true;
      return null;
    }

    const began = performance.now();
    const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
    const { canvas } = this.pen;
    if (canvas.width < w || canvas.height < h) {
      canvas.width = Math.max(canvas.width, w);
      canvas.height = Math.max(canvas.height, h);
    }
    this.pen.setTransform(1, 0, 0, 1, 0, 0);
    this.pen.clearRect(0, 0, w, h);
    this.pen.save();
    this.pen.setTransform(scale, 0, 0, scale, 0, 0);
    draw(this.pen);
    this.pen.restore();
    const image = this.ck.MakeImage({
      width: w, height: h, colorType: this.ck.ColorType.RGBA_8888, alphaType: this.ck.AlphaType.Premul, colorSpace: this.ck.ColorSpace.SRGB,
    }, premultiply(this.pen.getImageData(0, 0, w, h).data), w * 4);
    if (!image) return null;
    const entry = { image, signature, scale, width: w, height: h };
    this.entries.set(key, entry);
    this.pixels += w * h;
    this.budget -= performance.now() - began;
    return entry;
  }

  clear(): void {
    for (const [key, entry] of this.entries) this.drop(key, entry);
  }

  private drop(key: string, entry: Entry): void {
    this.entries.delete(key);
    this.pixels -= entry.width * entry.height;
    entry.image.delete();
  }
}

/** Without this, edges pick up a dark or light fringe when an image is stretched. */
function premultiply(data: Uint8ClampedArray): Uint8ClampedArray {
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3]!;
    if (alpha === 255 || alpha === 0) continue;
    data[i] = (data[i]! * alpha) / 255;
    data[i + 1] = (data[i + 1]! * alpha) / 255;
    data[i + 2] = (data[i + 2]! * alpha) / 255;
  }
  return data;
}
