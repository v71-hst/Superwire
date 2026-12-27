import { clamp, type Point, type Rect } from "./geometry";

/** screen = world * scale + (x, y), in CSS pixels. */
export interface Camera { x: number; y: number; scale: number }
export interface Viewport { width: number; height: number; /** Left strip hidden under the panel. */ inset: number }

/** How far a person can zoom out by hand. Fitting a very large plan may go further. */
export const MIN_SCALE = 0.1;
export const MAX_SCALE = 2.5;
/** Fitting never makes a small map look blown up. */
const MAX_FIT_SCALE = 1;
const PADDING = 48;
/** Space between the bars at the top and the first card. */
const BAR_GAP = 16;
/**
 * Where the legend and the search end, by how wide the tab is, in CSS pixels. See .floater in styles.css:
 * up to 1230 the legend moves below the search, and in the narrowest tabs it breaks into two lines.
 */
const BARS = [{ upTo: 930, bottom: 146 }, { upTo: 1230, bottom: 112 }, { upTo: Infinity, bottom: 60 }];

export function toScreen(camera: Camera, p: Point): Point {
  return { x: p.x * camera.scale + camera.x, y: p.y * camera.scale + camera.y };
}

export function toWorld(camera: Camera, p: Point): Point {
  return { x: (p.x - camera.x) / camera.scale, y: (p.y - camera.y) / camera.scale };
}

export function visibleWorld(camera: Camera, view: Viewport): Rect {
  const at = toWorld(camera, { x: 0, y: 0 });
  return { ...at, w: view.width / camera.scale, h: view.height / camera.scale };
}

/** Changes the scale while the world point under `anchor` stays where it is. */
export function zoomAt(camera: Camera, anchor: Point, scale: number): Camera {
  // A fitted view can already be below the limit. Zooming must not make it jump back up.
  const next = clamp(scale, Math.min(MIN_SCALE, camera.scale), MAX_SCALE);
  const fixed = toWorld(camera, anchor);
  return { x: anchor.x - fixed.x * next, y: anchor.y - fixed.y * next, scale: next };
}

/** The part of the screen the panel does not cover. A panel that covers nearly everything is ignored. */
export function clearArea(view: Viewport): Rect {
  const left = view.width - view.inset >= 200 ? view.inset : 0;
  return { x: left, y: 0, w: view.width - left, h: view.height };
}

/** Room to leave at the top. Next to the panel the legend and search float over the map. In a narrow tab they sit below it. */
function topRoom(view: Viewport): number {
  if (view.inset === 0) return PADDING;
  return BARS.find(({ upTo }) => view.width <= upTo)!.bottom + BAR_GAP;
}

/** Centres the area at the given scale, or at the largest scale that shows all of it if that is smaller. */
export function fitTo(area: Rect, view: Viewport, wanted = MAX_FIT_SCALE): Camera {
  const clear = clearArea(view), top = topRoom(view);
  const room = {
    w: Math.max(1, clear.w - PADDING * 2),
    h: Math.max(1, clear.h - top - PADDING),
  };
  const scale = Math.min(wanted, room.w / area.w, room.h / area.h);
  // The middle of the tab looks best, so only an area that would reach under the bars moves down.
  const middle = Math.max(clear.y + clear.h / 2, top + (area.h * scale) / 2);
  return {
    x: clear.x + clear.w / 2 - (area.x + area.w / 2) * scale,
    y: middle - (area.y + area.h / 2) * scale,
    scale,
  };
}

/** Moves between two views with an even zoom and a straight path for whatever is in the middle. */
export function between(from: Camera, to: Camera, view: Viewport, t: number): Camera {
  if (t >= 1) return to;
  const middle = { x: view.width / 2, y: view.height / 2 };
  const a = toWorld(from, middle), b = toWorld(to, middle);
  const scale = from.scale * Math.pow(to.scale / from.scale, t);
  return {
    x: middle.x - (a.x + (b.x - a.x) * t) * scale,
    y: middle.y - (a.y + (b.y - a.y) * t) * scale,
    scale,
  };
}
