import type { Id } from "../../shared/types";
import {
  boundsOf, CARD, cardRect, clamp, contains, edgePoint, Grid, inflate, NORMAL, overlaps, SIDES,
  type Point, type Rect, type Side,
} from "./geometry";

export interface Box { id: Id; x: number; y: number }
export interface LinkInput { id: Id; from: Id; to: Id; /** Ways to show its label, best first and each narrower than the last. Empty for none. */ labels: readonly LabelSize[] }
export interface LabelSize { w: number; h: number; /** True when it was squeezed and may miss words. */ cut?: boolean }

export interface Curve { a: Point; b: Point; c: Point; d: Point }
export interface Route {
  id: Id;
  from: Id;
  to: Id;
  fromSide: Side;
  toSide: Side;
  curve: Curve;
  /** The curve as short straight pieces, for hit testing and for keeping labels off other links. */
  points: Point[];
  /** Everything the link draws, label included. */
  bounds: Rect;
  label: Rect | null;
  /** Which of the link's labels fits there. */
  labelShape: number;
  /** Where along the curve the label sits, 0 to 1. */
  labelAt: number;
}

export const LABEL_HEIGHT = 26;
/** Space between the arrow's tip and the card it points at. */
const TIP_GAP = 3;
const LABEL_SPOTS = [0.5, 0.42, 0.58, 0.34, 0.66, 0.26, 0.74, 0.18, 0.82];
const COST_STEPS = 14;
/** A label this close to a card leaves nothing of the line to see. */
const LABEL_CLEAR = 4;
/** This much room beside a label shows where the line starts and which way it points. */
const LABEL_ROOM = 12;

type Sides = Pick<Route, "fromSide" | "toSide">;
interface Ends { link: LinkInput; from: Box; to: Box }

/**
 * Draws every link as one smooth curve between two card edges.
 * With `previous`, only links of the moved card may change sides, so the rest of the map holds still during a drag.
 * Links whose ends are missing are left out.
 */
export function routeLinks(
  boxes: readonly Box[], links: readonly LinkInput[], previous?: { routes: ReadonlyMap<Id, Route>; moved: Id },
): Map<Id, Route> {
  const byId = new Map(boxes.map((box) => [box.id, box]));
  const cards = new Grid<Box>(256);
  for (const box of boxes) cards.add(cardRect(box), box);

  const ends: Ends[] = [];
  const sides = new Map<Id, Sides>();
  for (const link of links) {
    const from = byId.get(link.from), to = byId.get(link.to);
    if (!from || !to) continue;
    ends.push({ link, from, to });
    const old = previous?.routes.get(link.id);
    const keep = old && old.from === link.from && old.to === link.to && previous?.moved !== link.from && previous?.moved !== link.to;
    sides.set(link.id, keep ? old : chooseSides(from, to, cards, old));
  }

  const offsets = spreadPorts(ends, sides);
  const routes = ends.map(({ link, from, to }): Route => {
    const { fromSide, toSide } = sides.get(link.id)!;
    const offset = offsets.get(link.id)!;
    const curve = shape(edgePoint(from, fromSide, offset.from), fromSide, edgePoint(to, toSide, offset.to), toSide, TIP_GAP);
    const points = flatten(curve);
    return { id: link.id, from: link.from, to: link.to, fromSide, toSide, curve, points, bounds: boundsOfPoints(points), label: null, labelShape: 0, labelAt: 0.5 };
  });
  placeLabels(routes, new Map(links.map((link) => [link.id, link.labels])), cards, previous?.routes);

  return new Map(routes.map((route) => {
    const old = previous?.routes.get(route.id);
    return [route.id, old && sameRoute(old, route) ? old : route];
  }));
}

export function pointAt({ a, b, c, d }: Curve, t: number): Point {
  const u = 1 - t, i = u * u * u, j = 3 * u * u * t, k = 3 * u * t * t, l = t * t * t;
  return { x: i * a.x + j * b.x + k * c.x + l * d.x, y: i * a.y + j * b.y + k * c.y + l * d.y };
}

/** A curve that leaves and arrives at right angles to the edges. */
export function shape(start: Point, startSide: Side, end: Point, endSide: Side, gap: number): Curve {
  const n = NORMAL[startSide], m = NORMAL[endSide];
  const tip = { x: end.x + m.x * gap, y: end.y + m.y * gap };
  const parallel = n.x * m.x + n.y * m.y !== 0;
  const reach = (forward: number) =>
    forward > 0 ? Math.max(forward * (parallel ? 0.5 : 0.6), 24) : 60 + Math.min(100, -forward * 0.5);
  const out = reach((tip.x - start.x) * n.x + (tip.y - start.y) * n.y);
  const back = reach((start.x - tip.x) * m.x + (start.y - tip.y) * m.y);
  return {
    a: start,
    b: { x: start.x + n.x * out, y: start.y + n.y * out },
    c: { x: tip.x + m.x * back, y: tip.y + m.y * back },
    d: tip,
  };
}

function chooseSides(from: Box, to: Box, cards: Grid<Box>, old: Sides | undefined): Sides {
  if (from === to) return { fromSide: "right", toSide: "top" };
  let best: Sides = { fromSide: "right", toSide: "left" }, bestCost = Infinity;
  for (const fromSide of SIDES) {
    for (const toSide of SIDES) {
      const kept = old?.fromSide === fromSide && old.toSide === toSide ? 30 : 0;
      const cost = sideCost(from, fromSide, to, toSide, cards) - kept;
      if (cost < bestCost) [best, bestCost] = [{ fromSide, toSide }, cost];
    }
  }
  return best;
}

/** Longer, twistier and more hidden is worse. Units are roughly pixels of extra length. */
function sideCost(from: Box, fromSide: Side, to: Box, toSide: Side, cards: Grid<Box>): number {
  const start = edgePoint(from, fromSide), end = edgePoint(to, toSide);
  const n = NORMAL[fromSide], m = NORMAL[toSide];
  const dx = end.x - start.x, dy = end.y - start.y;
  let cost = 0;
  const facing = n.x * m.x + n.y * m.y;
  // Leaving and arriving on the same side makes a detour, worth it only to get around something.
  if (facing > 0) cost += 200;
  else {
    if (dx * n.x + dy * n.y <= 0) cost += 160;
    if (dx * m.x + dy * m.y >= 0) cost += 160;
  }
  // A sideways step between facing edges needs an S, which reads worse than one clean bend.
  if (facing < 0) cost += 0.5 * Math.abs(n.x !== 0 ? dy : dx);

  const curve = shape(start, fromSide, end, toSide, TIP_GAP);
  let last = curve.a;
  for (let i = 1; i <= COST_STEPS; i++) {
    const p = pointAt(curve, i / COST_STEPS);
    cost += Math.hypot(p.x - last.x, p.y - last.y);
    last = p;
    if (i === COST_STEPS) break;
    for (const card of cards.at(p)) {
      const own = card === from || card === to;
      if (contains(cardRect(card), p, own ? -2 : 6)) cost += 90;
    }
  }
  return cost;
}

interface Port { link: Id; end: "from" | "to"; other: Point; tie: number }

/** Links that share an edge get their own spot on it, in the order of where they lead, so they do not cross at the card. */
function spreadPorts(ends: readonly Ends[], sides: ReadonlyMap<Id, Sides>): Map<Id, { from: number; to: number }> {
  const edges = new Map<string, Port[]>();
  const offsets = new Map<Id, { from: number; to: number }>();
  const add = (card: Id, side: Side, port: Port) => {
    const key = `${card}|${side}`;
    const ports = edges.get(key);
    if (ports) ports.push(port);
    else edges.set(key, [port]);
  };
  ends.forEach(({ link, from, to }, index) => {
    const { fromSide, toSide } = sides.get(link.id)!;
    offsets.set(link.id, { from: 0, to: 0 });
    add(link.from, fromSide, { link: link.id, end: "from", other: to, tie: index });
    // Two links between the same edges stay nested around a corner only if their order flips on one end.
    const n = NORMAL[fromSide], m = NORMAL[toSide];
    const flip = n.x * m.x + n.y * m.y === 0 && (n.x + n.y) * (m.x + m.y) < 0 ? -1 : 1;
    add(link.to, toSide, { link: link.id, end: "to", other: from, tie: index * flip });
  });

  const alone = new Set<string>();
  for (const [key, ports] of edges) {
    const across = key.endsWith("|top") || key.endsWith("|bottom");
    const axis = across ? "x" : "y";
    ports.sort((p, q) => p.other[axis] - q.other[axis] || p.tie - q.tie);
    if (ports.length === 1) alone.add(`${ports[0]!.link}|${ports[0]!.end}`);
    const step = across ? Math.min(80, 180 / (ports.length - 1)) : Math.min(24, 40 / (ports.length - 1));
    ports.forEach((port, i) => {
      offsets.get(port.link)![port.end] = ports.length === 1 ? 0 : (i - (ports.length - 1) / 2) * step;
    });
  }

  // An end that has its edge to itself slides to face the other end when it can, so a slight S becomes a straight line.
  for (const { link, from, to } of ends) {
    const { fromSide, toSide } = sides.get(link.id)!;
    const n = NORMAL[fromSide], m = NORMAL[toSide];
    if (from === to || n.x * m.x + n.y * m.y !== -1) continue;
    const axis = n.x === 0 ? "x" : "y";
    const limit = n.x === 0 ? CARD.w / 2 - 28 : CARD.h / 2 - 20;
    const offset = offsets.get(link.id)!;
    const apart = to[axis] - from[axis];
    const reach = (end: "from" | "to", wanted: number) => alone.has(`${link.id}|${end}`) && Math.abs(wanted) <= limit;
    if (offset.from - apart === offset.to) continue;
    if (reach("to", offset.from - apart)) offset.to = offset.from - apart;
    else if (reach("from", offset.to + apart)) offset.from = offset.to + apart;
  }
  return offsets;
}

function flatten(curve: Curve): Point[] {
  const rough = Math.hypot(curve.d.x - curve.a.x, curve.d.y - curve.a.y) + 60;
  const steps = clamp(Math.ceil(rough / 14), 10, 60);
  return Array.from({ length: steps + 1 }, (_, i) => pointAt(curve, i / steps));
}

function boundsOfPoints(points: readonly Point[]): Rect {
  return inflate(boundsOf(points.map((p) => ({ ...p, w: 0, h: 0 })))!, 10);
}

/**
 * Slides each label along its link to a spot clear of cards, other labels and other links, as far as there is one.
 * Cards are drawn over labels, so a label that fits nowhere takes a narrower shape.
 */
function placeLabels(
  routes: readonly Route[], labels: ReadonlyMap<Id, readonly LabelSize[]>, cards: Grid<Box>, previous: ReadonlyMap<Id, Route> | undefined,
): void {
  const lines = new Grid<{ id: Id; p: Point }>(48);
  for (const route of routes) for (const p of route.points) lines.add({ ...p, w: 0, h: 0 }, { id: route.id, p });
  const placed = new Grid<Rect>(128);

  // Short links have the fewest spots to offer, so they pick first.
  const byRoom = routes.filter((route) => labels.get(route.id)!.length > 0).sort((a, b) => a.points.length - b.points.length);
  for (const route of byRoom) {
    const before = previous?.get(route.id)?.labelAt;
    let best: Rect | null = null, bestCost = Infinity;
    for (const [shape, { w, h, cut }] of labels.get(route.id)!.entries()) {
      for (const t of LABEL_SPOTS) {
        const at = pointAt(route.curve, t);
        const rect = { x: at.x - w / 2, y: at.y - h / 2, w, h };
        let cost = Math.abs(t - 0.5) * 60 + (before !== undefined && before !== t ? 25 : 0) + shape * 30 + (cut ? 200 : 0);
        if (cost >= bestCost) continue;
        const around = inflate(rect, LABEL_ROOM);
        const close = cards.near(around).map(cardRect).filter((card) => overlaps(card, around));
        // When it is hidden wherever it goes, the narrowest shape hides the least.
        if (close.some((card) => overlaps(card, inflate(rect, LABEL_CLEAR)))) cost += 1000 + w * 10;
        else if (close.length > 0) cost += 60;
        if (placed.near(rect).some((other) => overlaps(other, rect))) cost += 500;
        cost += 40 * lines.near(rect).filter((line) => line.id !== route.id && contains(rect, line.p, 3)).length;
        if (cost < bestCost) [best, bestCost, route.labelAt, route.labelShape] = [rect, cost, t, shape];
      }
    }
    if (!best) continue;
    route.label = best;
    route.bounds = boundsOf([route.bounds, best])!;
    placed.add(best, best);
  }
}

function sameRoute(a: Route, b: Route): boolean {
  const near = (p: Point, q: Point) => Math.abs(p.x - q.x) < 0.01 && Math.abs(p.y - q.y) < 0.01;
  return a.from === b.from && a.to === b.to && a.labelAt === b.labelAt && a.labelShape === b.labelShape && a.label?.w === b.label?.w
    && near(a.curve.a, b.curve.a) && near(a.curve.b, b.curve.b) && near(a.curve.c, b.curve.c) && near(a.curve.d, b.curve.d);
}
