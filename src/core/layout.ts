// Where the systems stand on the map. The panel and the core share this, so a place is saved where it was shown.

import type { Id, Plan } from "../shared/types";

const COLUMN = 376, ROW = 136;

export interface Place { x: number; y: number }
export type Places = ReadonlyMap<Id, Place>;

/**
 * Saved places, plus a free spot for every system nobody has moved yet. Pass what this returned last time,
 * so a new wire, a new system or one moved card never shifts the others.
 */
export function placeSystems(plan: Plan, before: Places = new Map()): Map<Id, Place> {
  const places = new Map<Id, Place>();
  for (const { id } of plan.systems) {
    // Agents choose ids, and every object has a "constructor".
    const at = (Object.hasOwn(plan.layout, id) ? plan.layout[id] : undefined) ?? before.get(id);
    if (at) places.set(id, at);
  }
  const free = ({ x, y }: Place): boolean =>
    [...places.values()].every((p) => Math.abs(p.x - x) >= COLUMN - 80 || Math.abs(p.y - y) >= ROW - 40);
  const order = byConnection(plan);
  const rows = Math.max(1, Math.ceil(Math.sqrt(order.length)));
  order.forEach((id, i) => {
    if (places.has(id)) return;
    const spot = { x: Math.floor(i / rows) * COLUMN, y: (i % rows) * ROW };
    while (!free(spot)) spot.y += ROW;
    places.set(id, spot);
  });
  return places;
}

/** Systems in the order you would meet them by following wires, so connected ones land close together. */
function byConnection(plan: Plan): Id[] {
  const next = new Map<Id, Id[]>(plan.systems.map((s) => [s.id, []]));
  const hasIncoming = new Set<Id>();
  for (const wire of plan.wires) {
    next.get(wire.from)?.push(wire.to);
    hasIncoming.add(wire.to);
  }
  const queue = [...plan.systems.filter((s) => !hasIncoming.has(s.id)), ...plan.systems].map((s) => s.id);
  const seen = new Set<Id>();
  for (const start of queue) {
    const line = [start];
    for (const id of line) {
      if (seen.has(id) || !next.has(id)) continue;
      seen.add(id);
      line.push(...(next.get(id) ?? []));
    }
  }
  return [...seen];
}
