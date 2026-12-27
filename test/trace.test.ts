import { expect, test } from "vitest";
import { traceDesign } from "../src/core/trace";
import type { Effect, Id, Plan, Problem, System, Wire } from "../src/shared/types";

const system = (id: Id, more: Partial<System> = {}): System => ({
  id, rev: 1, name: id.charAt(0).toUpperCase() + id.slice(1), when: "ship", status: "active", summary: "", why: "", rules: [], ideas: [], ...more,
});
const wire = (from: Id, effect: Effect, to: Id, more: Partial<Wire> = {}): Wire =>
  ({ id: `${from}-${to}`, rev: 1, from, to, effect, label: effect, status: "active", build: "not_made", files: [], ...more });
const problem = (no: number, about: Id[], more: Partial<Problem> = {}): Problem =>
  ({ id: `p${no}`, rev: 1, no, kind: "look_into", title: "", detail: "", about: about.map((s) => ({ system: s })), options: [], source: "human", status: "open", ...more });
const off = { status: "on_hold", statusNote: { at: "2026-12-03T10:00:00.000Z", reason: "Waiting for art" } } as const;

const plan = (more: Partial<Plan> = {}): Plan => ({
  game: { rev: 1, name: "Tidebreak", pitch: "", rules: [] },
  systems: ["zones", "coins", "eggs", "pets", "shop"].map((id) => system(id)),
  wires: [wire("zones", "gives", "coins"), wire("eggs", "costs", "coins"), wire("eggs", "turns_into", "pets"), wire("pets", "boosts", "coins")],
  lessons: [], problems: [], walkthroughs: [], sections: [], submissions: [], notes: [], layout: {}, ...more,
});
const walk = (...path: Id[]) => ({ name: "Buy an egg", steps: path.map((id) => ({ system: id, what: `at ${id}` })) });

test("follows the wires, also against the arrow", () => {
  const { steps, found } = traceDesign(plan(), walk("zones", "coins", "eggs", "pets", "coins"));
  expect(steps.map((s) => s.wire)).toEqual(["zones-coins", "eggs-coins", "eggs-pets", "pets-coins", undefined]);
  expect(steps[0]).toEqual({ system: "zones", what: "at zones", wire: "zones-coins", problems: [], notes: [] });
  expect(found).toEqual([]);
});

test("a problem sits on the step between its systems, or once at the first step it touches", () => {
  const problems = [
    problem(3, ["coins"]), problem(1, ["coins", "pets", "shop"]), problem(2, ["eggs", "pets"]),
    problem(4, ["shop"]), problem(5, ["eggs"], { status: "settled" }),
  ];
  const { steps } = traceDesign(plan({ problems }), walk("zones", "coins", "eggs", "pets", "coins"));
  expect(steps.map((s) => s.problems)).toEqual([[], [3], [2], [1], []]);
});

test("a missing connection is found once, and not again when it already has a number", () => {
  const path = walk("zones", "shop", "zones");
  const { steps, found } = traceDesign(plan(), path);
  expect(steps[0]).not.toHaveProperty("wire");
  expect(found).toMatchObject([{ key: "no-step:shop+zones", kind: "look_into" }]);
  const known = plan({ problems: [problem(1, ["zones", "shop"], { key: "no-step:shop+zones", source: "check" })] });
  expect(traceDesign(known, path)).toMatchObject({ steps: [{ problems: [1] }, { problems: [1] }, {}], found: [] });
});

test("says when a step is off limits, for later, or not in the plan", () => {
  const systems = [system("zones", off), system("coins", { when: "later" })];
  const { steps, found } = traceDesign(plan({ systems, wires: [] }), walk("zones", "coins", "moon"));
  expect(steps.map((s) => s.notes)).toEqual([
    ["Zones is on hold (3 Dec 2026): Waiting for art."],
    ["Coins is planned for later, not the first release."],
    ['There is no system called "moon" in the plan.'],
  ]);
  expect(found).toEqual([]);
});

test("a paused connection is explained instead of followed", () => {
  const { steps, found } = traceDesign(plan({ wires: [wire("zones", "gives", "coins", off)] }), walk("zones", "coins"));
  expect(steps[0]).not.toHaveProperty("wire");
  expect(steps[0]?.notes).toEqual(['The connection "gives" to the next step is on hold (3 Dec 2026): Waiting for art.']);
  expect(found).toEqual([]);
});
