import type { Id } from "../../shared/types";
import {
  CARD, cardRect, contains, distanceToSegment, edgePoint, overlaps, SIDES, type Point, type Rect, type Side,
} from "./geometry";
import type { Box, Route } from "./routing";

export type Hit = { handle: Side; node: Id } | { node: Id } | { link: Id };

const HANDLE_REACH = 11;
/** Over a card a handle never takes more than this much of its height, so a small card can still be picked up. */
const HANDLE_SHARE = 0.25;
const LINK_REACH = 7;

/**
 * What is under a world point. Later boxes are drawn on top, so they win.
 * Handles only count on the card that is showing them. Reach is in screen pixels, so it feels the same at any zoom.
 */
export function hitTest(
  p: Point, scale: number, boxes: readonly Box[], routes: Iterable<Route>, showingHandles: Id | null,
): Hit | null {
  const box = boxAt(p, boxes);
  const reach = box ? Math.min(HANDLE_REACH, CARD.h * HANDLE_SHARE * scale) : HANDLE_REACH;
  const handles = showingHandles === null ? undefined : boxes.find((box) => box.id === showingHandles);
  if (handles) {
    for (const side of SIDES) {
      const at = edgePoint(handles, side);
      if (Math.hypot(at.x - p.x, at.y - p.y) * scale <= reach) return { handle: side, node: handles.id };
    }
  }
  if (box) return { node: box.id };

  let nearest: Id | null = null, best = LINK_REACH / scale;
  for (const route of routes) {
    if (!contains(route.bounds, p, best)) continue;
    if (route.label && contains(route.label, p)) return { link: route.id };
    for (let i = 1; i < route.points.length; i++) {
      const distance = distanceToSegment(p, route.points[i - 1]!, route.points[i]!);
      if (distance < best) [nearest, best] = [route.id, distance];
    }
  }
  return nearest === null ? null : { link: nearest };
}

export function boxAt<T extends Box>(p: Point, boxes: readonly T[]): T | undefined {
  return boxes.findLast((box) => contains(cardRect(box), p));
}

export function visibleBoxes<T extends Box>(boxes: readonly T[], area: Rect): T[] {
  return boxes.filter((box) => overlaps(cardRect(box), area));
}

export function visibleRoutes(routes: Iterable<Route>, area: Rect): Route[] {
  const seen: Route[] = [];
  for (const route of routes) if (overlaps(route.bounds, area)) seen.push(route);
  return seen;
}
