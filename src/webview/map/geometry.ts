export interface Point { x: number; y: number }
export interface Rect { x: number; y: number; w: number; h: number }
export type Side = "top" | "right" | "bottom" | "left";

/** Every card is the same size. A node's x and y are its top left corner. */
export const CARD = { w: 240, h: 64, radius: 18 } as const;

export const SIDES: readonly Side[] = ["right", "left", "bottom", "top"];

export const NORMAL: Readonly<Record<Side, Point>> = {
  top: { x: 0, y: -1 }, right: { x: 1, y: 0 }, bottom: { x: 0, y: 1 }, left: { x: -1, y: 0 },
};

export function cardRect(at: Point): Rect {
  return { x: at.x, y: at.y, w: CARD.w, h: CARD.h };
}

/** A point on the card's edge, moved along that edge from its middle by `offset`. */
export function edgePoint(at: Point, side: Side, offset = 0): Point {
  const n = NORMAL[side];
  return {
    x: at.x + CARD.w / 2 + (n.x * CARD.w) / 2 + (n.x === 0 ? offset : 0),
    y: at.y + CARD.h / 2 + (n.y * CARD.h) / 2 + (n.y === 0 ? offset : 0),
  };
}

export function contains(r: Rect, p: Point, margin = 0): boolean {
  return p.x >= r.x - margin && p.x <= r.x + r.w + margin && p.y >= r.y - margin && p.y <= r.y + r.h + margin;
}

export function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

export function inflate(r: Rect, by: number): Rect {
  return { x: r.x - by, y: r.y - by, w: r.w + by * 2, h: r.h + by * 2 };
}

export function boundsOf(rects: Iterable<Rect>): Rect | null {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const r of rects) {
    left = Math.min(left, r.x);
    top = Math.min(top, r.y);
    right = Math.max(right, r.x + r.w);
    bottom = Math.max(bottom, r.y + r.h);
  }
  return left > right ? null : { x: left, y: top, w: right - left, h: bottom - top };
}

export function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

export function distanceToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const length2 = dx * dx + dy * dy;
  const t = length2 === 0 ? 0 : clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / length2, 0, 1);
  return Math.hypot(p.x - a.x - dx * t, p.y - a.y - dy * t);
}

/** Finds things by place without walking all of them. */
export class Grid<T> {
  private readonly cells = new Map<string, T[]>();
  constructor(private readonly size: number) {}

  add(area: Rect, item: T): void {
    this.eachCell(area, (key) => {
      const cell = this.cells.get(key);
      if (cell) cell.push(item);
      else this.cells.set(key, [item]);
    });
  }

  /** Items whose cells touch the area. An item that spans several cells can come up more than once. */
  near(area: Rect): T[] {
    const found: T[] = [];
    this.eachCell(area, (key) => {
      const cell = this.cells.get(key);
      if (cell) found.push(...cell);
    });
    return found;
  }

  at(p: Point): readonly T[] {
    return this.cells.get(`${Math.floor(p.x / this.size)},${Math.floor(p.y / this.size)}`) ?? [];
  }

  private eachCell(area: Rect, visit: (key: string) => void): void {
    const right = Math.floor((area.x + area.w) / this.size), bottom = Math.floor((area.y + area.h) / this.size);
    for (let cx = Math.floor(area.x / this.size); cx <= right; cx++) {
      for (let cy = Math.floor(area.y / this.size); cy <= bottom; cy++) visit(`${cx},${cy}`);
    }
  }
}
