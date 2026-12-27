import type { Canvas, CanvasKit, GrDirectContext, Image, Paint, Surface } from "canvaskit-wasm";
import type { Point } from "./geometry";
import type { Sprite } from "./sprites";

/** A sprite, where its top left corner goes, and how much it is stretched. All in device pixels. */
export interface Placed { sprite: Sprite; at: Point; stretch: number }

/** Every graphics card handles this size. It holds far more than one screen of cards at normal density. */
const SIZE = 2048;
/** Above this share of it, gaps between large images can make them not fit after all. */
const FILL = 0.6;
/** Fewer images than this are as quick to draw one by one. */
const WORTH_IT = 40;
/** Empty pixels between images, so a stretched one never picks up its neighbour's edge. */
const GAP = 2;

/** Gives out places for images in rows of similar height. Nothing is given back until everything is cleared. */
export class Shelves {
  private rows: { y: number; h: number; used: number }[] = [];
  private bottom = 0;

  constructor(private readonly size: number) {}

  take(w: number, h: number): Point | null {
    let row = this.rows.find((each) => h <= each.h && h > each.h * 0.7 && each.used + w <= this.size);
    if (!row) {
      if (w > this.size || this.bottom + h > this.size) return null;
      row = { y: this.bottom, h, used: 0 };
      this.rows.push(row);
      this.bottom += h + GAP;
    }
    const at = { x: row.used, y: row.y };
    row.used += w + GAP;
    return at;
  }

  clear(): void {
    this.rows = [];
    this.bottom = 0;
  }
}

/**
 * Keeps the cards' images together in one large image on the graphics card, so all cards are drawn in one go.
 * Drawing each image by itself takes most of the frame once a few hundred cards are in view.
 */
export class Atlas {
  private readonly surface: Surface | null;
  private readonly copy: Paint;
  private readonly shelves = new Shelves(SIZE);
  private slots = new Map<Sprite, Point>();
  private image: Image | null = null;

  constructor(private readonly ck: CanvasKit, context: GrDirectContext) {
    this.surface = ck.MakeRenderTarget(context, SIZE, SIZE);
    this.copy = new ck.Paint();
    this.copy.setBlendMode(ck.BlendMode.Src);
  }

  /** Draws the images in the order given. Returns false, having drawn nothing, if this is not the way to do it. */
  draw(canvas: Canvas, items: readonly Placed[], paint: Paint): boolean {
    if (!this.surface || items.length < WORTH_IT || !(this.hold(items) || this.startOver(items))) return false;
    const from = new Float32Array(items.length * 4), to = new Float32Array(items.length * 4);
    items.forEach(({ sprite, at, stretch }, i) => {
      const slot = this.slots.get(sprite)!;
      from.set([slot.x, slot.y, slot.x + sprite.width, slot.y + sprite.height], i * 4);
      to.set([stretch, 0, at.x, at.y], i * 4);
    });
    this.image ??= this.surface.makeImageSnapshot();
    canvas.drawAtlas(this.image, from, to, paint, this.ck.BlendMode.SrcOver, null,
      { filter: this.ck.FilterMode.Linear, mipmap: this.ck.MipmapMode.None });
    return true;
  }

  dispose(): void {
    this.image?.delete();
    this.surface?.delete();
    this.copy.delete();
  }

  /** Copies in the images that are not here yet. Returns false when there is no room left. */
  private hold(items: readonly Placed[]): boolean {
    for (const { sprite } of items) {
      if (this.slots.has(sprite)) continue;
      const slot = this.shelves.take(sprite.width, sprite.height);
      if (!slot) return false;
      this.changing().drawImageOptions(sprite.image, slot.x, slot.y, this.ck.FilterMode.Nearest, this.ck.MipmapMode.None, this.copy);
      this.slots.set(sprite, slot);
    }
    return true;
  }

  /** Throws out the images of cards that left the screen or changed, which are never removed one by one. */
  private startOver(items: readonly Placed[]): boolean {
    const wanted = [...new Set(items.map(({ sprite }) => sprite))].reduce((sum, { width, height }) => sum + width * height, 0);
    if (wanted > SIZE * SIZE * FILL) return false;
    this.slots = new Map();
    this.shelves.clear();
    this.changing().clear(this.ck.TRANSPARENT);
    return this.hold(items);
  }

  /** The old picture has to go before drawing, or the graphics card would copy all of it first. */
  private changing(): Canvas {
    this.image?.delete();
    this.image = null;
    return this.surface!.getCanvas();
  }
}
