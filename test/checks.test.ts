import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { validateChanges } from "../src/core/changes";
import { runChecks, syncProblems } from "../src/core/checks";
import { createHumanApi } from "../src/core/humanApi";
import { createStore } from "../src/core/store";
import type { Effect, Id, Plan, Problem, Rule, Store, System, Wire } from "../src/shared/types";

const rule = (id: Id, text: string, more: Partial<Rule> = {}): Rule =>
  ({ id, text, status: "active", build: "not_made", files: [], ...more });
/** Strings become rules r1, r2 and so on. */
const system = (id: Id, rules: (string | Rule)[] = ["Works as planned"], more: Partial<System> = {}): System => ({
  id, rev: 0, name: id.charAt(0).toUpperCase() + id.slice(1), when: "ship", status: "active", summary: "", why: "",
  rules: rules.map((r, i) => (typeof r === "string" ? rule(`r${i + 1}`, r) : r)), ideas: [], ...more,
});
const wire = (from: Id, effect: Effect, to: Id, more: Partial<Wire> = {}): Wire => ({
  id: `${from}-${effect}-${to}`, rev: 0, from, to, effect, label: effect, status: "active", build: "not_made", files: [], ...more,
});
const plan = (systems: System[], wires: Wire[] = [], more: Partial<Plan> = {}): Plan => ({
  game: { rev: 1, name: "Tidebreak", pitch: "", rules: [] },
  systems, wires, lessons: [], problems: [], walkthroughs: [], sections: [], submissions: [], notes: [], layout: {}, ...more,
});
const removed = { status: "removed", statusNote: { at: "2026-12-03T10:00:00.000Z", reason: "It felt unfair" } } as const;
const onHold = { ...removed, status: "on_hold" } as const;

/** Only the problems of one check, so a test plan does not have to be perfect in every other way. */
const found = (p: Plan, check: string) => runChecks(p).filter((f) => f.key.startsWith(`${check}:`));
const keys = (p: Plan, check: string) => found(p, check).map((f) => f.key);

test("a finished plan raises nothing", () => {
  const p = plan(
    [
      system("zones", ["Zone 2 costs 500 coins to open", "Zone 3 costs 900 coins to open", "Each zone holds up to 20 chests"]),
      system("coins", ["Coins never go below 0"]),
      system("eggs", ["Common eggs cost 100 coins", "Rare eggs cost 500 coins", "An egg holds 1 pet"]),
      system("pets", ["The pet bag holds 50 pets", "When the bag is full, eggs cannot be opened", "Players can equip up to 3 pets", "Pass owners can equip up to 5 pets"]),
      system("gifts", [], { when: "later" }),
    ],
    [wire("zones", "gives", "coins"), wire("eggs", "costs", "coins"), wire("eggs", "turns_into", "pets"), wire("pets", "boosts", "coins")],
    { walkthroughs: [{ id: "buy", rev: 1, name: "Buy an egg", steps: ["zones", "coins", "eggs", "pets", "coins"].map((s) => ({ system: s, what: "" })) }] },
  );
  expect(runChecks(p)).toEqual([]);
});

test("a number-heavy plan with nothing wrong raises only its one real gap", () => {
  const p = plan(
    [
      system("zones", ["Zone 1 is free", "Zone 2 costs 1,000 coins", "Zone 3 costs 10,000 coins", "Coins respawn every 5 seconds", "Golden coins respawn every 60 seconds", "Each zone has 3 chests", "A small chest gives 50 coins", "A big chest gives 500 coins"]),
      system("coins", ["Coins are capped at 1 billion", "Anything over the cap is not counted", "New players start with 100 coins"]),
      system("eggs", ["Common eggs cost 250 coins", "Rare eggs cost 2,500 coins", "Hatching takes 3 seconds", "Fast hatch takes 1 second", "Legendary chance is 1%", "With the luck pass, legendary chance is 2%", "Players can hatch 1 egg at a time", "Players with the triple pass can hatch 3 eggs at a time"]),
      system("pets", ["The pet bag holds 50 pets", "The bag upgrade makes it hold 100 pets", "Players can equip 3 pets", "The pass lets players equip 5 pets", "3 of the same pet merge into 1 gold pet", "5 gold pets merge into 1 rainbow pet"]),
      system("rebirth", ["The first rebirth costs 1M coins", "The second rebirth costs 5M coins", "Players keep up to 3 pets after a rebirth", "Rebirth 5 unlocks gold eggs", "Rebirth 10 unlocks gold eggs again"]),
      system("quests", ["Easy quests give 100 coins", "Hard quests give 500 coins", "A 7 day streak gives 1,000 coins", "A 30 day streak gives 10,000 coins", "Rerolling a quest costs 50 coins", "Rerolling 3 quests costs 120 coins"]),
    ],
    [wire("zones", "gives", "coins"), wire("quests", "gives", "coins"), wire("eggs", "costs", "coins"), wire("eggs", "turns_into", "pets"), wire("pets", "boosts", "coins"), wire("rebirth", "resets", "coins")],
  );
  expect(runChecks(p).map((f) => f.key)).toEqual(["limit:pets/r1"]);
});

describe("needs", () => {
  const three = [system("pets"), system("eggs"), system("coins")];

  test("a loop is one contradiction naming everything in it", () => {
    const [loop, ...rest] = found(plan(three, [wire("pets", "needs", "eggs"), wire("eggs", "needs", "coins"), wire("coins", "needs", "pets")]), "loop");
    expect(rest).toEqual([]);
    expect(loop).toMatchObject({ key: "loop:coins+eggs+pets", kind: "contradicts", options: [] });
    expect(loop?.detail).toContain("Coins needs Pets, Pets needs Eggs and Eggs needs Coins.");
  });

  test("a chain, a loop of other effects or a removed link is no loop", () => {
    expect(keys(plan(three, [wire("pets", "needs", "eggs"), wire("eggs", "needs", "coins"), wire("pets", "needs", "coins")]), "loop")).toEqual([]);
    expect(keys(plan(three, [wire("pets", "needs", "eggs"), wire("eggs", "gives", "pets")]), "loop")).toEqual([]);
    expect(keys(plan(three, [wire("pets", "needs", "eggs"), wire("eggs", "needs", "pets", removed)]), "loop")).toEqual([]);
  });

  test("a ship system that needs a later one offers both ways out", () => {
    const p = plan([system("trading"), system("pets", undefined, { when: "later" })], [wire("trading", "needs", "pets")]);
    const [problem] = found(p, "ship-needs-later");
    expect(problem).toMatchObject({ kind: "contradicts", about: [{ system: "trading" }, { system: "pets" }] });
    expect(problem?.options.map((o) => o.changes)).toEqual([
      [{ type: "edit_system", system: "pets", when: "ship" }],
      [{ type: "edit_system", system: "trading", when: "later" }],
    ]);
  });

  test("a later system may need a ship one, and a ship one may boost a later one", () => {
    const later = system("pets", undefined, { when: "later" });
    expect(keys(plan([system("trading"), later], [wire("pets", "needs", "trading"), wire("trading", "boosts", "pets")]), "ship-needs-later")).toEqual([]);
  });
});

describe("connections to something off limits", () => {
  test("a removed system is one problem however many still lead to it, with when and why", () => {
    const p = plan([system("eggs"), system("quests"), system("pets", undefined, removed)], [wire("eggs", "turns_into", "pets"), wire("quests", "gives", "pets")]);
    const [problem, ...rest] = found(p, "off-limits");
    expect(rest).toEqual([]);
    expect(problem).toMatchObject({ key: "off-limits:pets:removed", kind: "contradicts", title: "Pets was removed, but Eggs and Quests still lead to it" });
    expect(problem?.detail).toContain("Pets was removed (3 Dec 2026): It felt unfair.");
  });

  test("a system on hold is only something to look into", () => {
    expect(found(plan([system("eggs"), system("pets", undefined, onHold)], [wire("eggs", "gives", "pets")]), "off-limits")).toMatchObject([{ kind: "look_into" }]);
  });

  test("nothing when the connection is out too, starts at the removed system, or can wait", () => {
    const gone = system("pets", undefined, removed);
    expect(keys(plan([system("eggs"), gone], [wire("eggs", "gives", "pets", removed)]), "off-limits")).toEqual([]);
    expect(keys(plan([system("eggs"), gone], [wire("pets", "boosts", "eggs")]), "off-limits")).toEqual([]);
    expect(keys(plan([system("eggs", undefined, { when: "later" }), system("pets", undefined, onHold)], [wire("eggs", "gives", "pets")]), "off-limits")).toEqual([]);
  });
});

describe("opposite effects", () => {
  const two = [system("pets"), system("coins")];

  test("the same system pulling another both ways is a question", () => {
    expect(found(plan(two, [wire("pets", "boosts", "coins"), wire("pets", "limits", "coins")]), "opposite")).toMatchObject([
      { key: "opposite:pets>coins:boosts+limits", kind: "look_into", title: "Should Pets boost or limit Coins?" },
    ]);
    expect(keys(plan(two, [wire("pets", "costs", "coins"), wire("pets", "gives", "coins")]), "opposite")).toEqual(["opposite:pets>coins:gives+costs"]);
  });

  test("different directions or effects that go together are fine", () => {
    expect(keys(plan(two, [wire("pets", "boosts", "coins"), wire("coins", "limits", "pets")]), "opposite")).toEqual([]);
    expect(keys(plan(two, [wire("pets", "boosts", "coins"), wire("pets", "gives", "coins")]), "opposite")).toEqual([]);
    expect(keys(plan(two, [wire("pets", "boosts", "coins"), wire("pets", "limits", "coins", onHold)]), "opposite")).toEqual([]);
  });
});

describe("empty systems", () => {
  test("no rules and no connections are each raised, one at a time", () => {
    const p = plan([system("pets", []), system("shop"), system("eggs"), system("coins")], [wire("eggs", "costs", "coins")]);
    expect(runChecks(p).map((f) => [f.key, f.kind])).toEqual([["no-rules:pets", "look_into"], ["no-wires:shop", "look_into"]]);
  });

  test("systems for later, off limits, or alone in a new plan are left alone", () => {
    const p = plan([system("eggs"), system("coins"), system("gifts", [], { when: "later" }), system("clicker", [], removed)], [wire("eggs", "costs", "coins")]);
    expect(runChecks(p)).toEqual([]);
    expect(runChecks(plan([system("eggs")]))).toEqual([]);
  });

  test("rules that were all removed count as none, paused ones do not", () => {
    const pair = (r: Rule) => plan([system("eggs", [r]), system("coins")], [wire("eggs", "costs", "coins")]);
    expect(keys(pair(rule("a", "Eggs glow", removed)), "no-rules")).toEqual(["no-rules:eggs"]);
    expect(keys(pair(rule("a", "Eggs glow", onHold)), "no-rules")).toEqual([]);
  });
});

describe("walkthroughs", () => {
  const walk = (id: Id, ...steps: Id[]) => ({ id, rev: 1, name: id, steps: steps.map((s) => ({ system: s, what: "x" })) });
  const systems = [system("zones"), system("coins"), system("eggs")];

  test("two walkthroughs with the same gap, in either direction, raise it once", () => {
    const p = plan(systems, [wire("zones", "gives", "coins")], { walkthroughs: [walk("a", "zones", "coins", "eggs"), walk("b", "eggs", "coins")] });
    expect(found(p, "no-step")).toMatchObject([{ key: "no-step:coins+eggs", kind: "look_into", title: "How do players get from Coins to Eggs?" }]);
  });

  test("walking against an arrow, staying put, or a paused connection is no gap", () => {
    const p = plan(systems, [wire("eggs", "costs", "coins"), wire("zones", "gives", "coins", onHold)], { walkthroughs: [walk("a", "zones", "coins", "coins", "eggs")] });
    expect(keys(p, "no-step")).toEqual([]);
  });
});

describe("two numbers for one thing", () => {
  const sameSystem = (a: string, b: string) => found(plan([system("pets", [a, b]), system("eggs"), system("coins")]), "numbers");

  test.each([
    ["Players can equip 3 pets", "You can equip up to 4 pets.", "contradicts"],
    ["Only one pet can be equipped", "3 pets can be equipped", "contradicts"],
    ["The gold egg costs 1,000 coins", "Gold eggs cost 2k coins", "contradicts"],
    ["Players can't equip more than 3 pets", "Players can equip at most 5 pets", "contradicts"],
    ["The max level is 50", "The max level is 100", "contradicts"],
    ["Zone 2 costs 500 coins", "Zone 2 costs 900 coins", "contradicts"],
    ["At level 5 players get 10 coins", "At level 5 players get 20 coins", "contradicts"],
    ["Players can equip 3 pets", "4 pets can be equipped", "look_into"],
    ["Trading unlocks at level 5", "Trading unlocks at level 10", "look_into"],
  ])("%s / %s", (a, b, kind) => {
    expect(sameSystem(a, b)).toMatchObject([{ key: "numbers:pets/r1+pets/r2", kind }]);
  });

  test.each([
    ["Players can equip 3 pets", "Players can equip three pets"],
    ["The egg costs 1,000 coins", "The egg costs 1k coins"],
    ["Gold pets earn 2x coins", "Rainbow pets earn 5x coins"],
    ["Players can equip 3 pets", "Pass owners can equip 5 pets"],
    ["Zone 2 costs 500 coins", "Zone 3 costs 900 coins"],
    ["Zone 2 has a boss", "Zone 3 has a boss"],
    ["Level 5 pets earn 10 coins", "Level 6 pets earn 20 coins"],
    ["3-star pets can fuse", "4-star pets can fuse"],
    ["Quests give up to 100 coins", "Quests give 50 coins"],
    ["Teams need at least 2 pets", "Teams need at most 5 pets"],
    ["Pets boost coins by 10%", "Pets boost coins by 2x"],
    ["Merging takes 10 seconds", "Merging takes 5 minutes"],
    ["Players get a crown after 5 wins", "Players get a crown after 50 wins"],
    ["Collect 10 pets to get a badge", "Collect 50 pets to get a badge"],
    ["10 wins give a chest", "50 wins give a chest"],
    ["If your bag has 5 pets you get a crown", "If your bag has 10 pets you get a crown"],
    ["The 2nd pet is free", "The 3rd pet is free"],
    ["A coin buys 2 gems", "A gem buys 3 coins"],
  ])("fine: %s / %s", (a, b) => {
    expect(sameSystem(a, b)).toEqual([]);
  });

  test("rules in two systems must say what they are about, and are only a question", () => {
    const across = (a: string, b: string) => found(plan([system("pets", [a]), system("shop", [b]), system("eggs")]), "numbers");
    expect(across("Players can equip 3 pets", "Players can equip 4 pets")).toMatchObject([{ kind: "look_into", title: "Pets and Shop disagree: 3 or 4?" }]);
    expect(across("Eggs cost 100 coins", "Eggs cost 250 coins")).toHaveLength(1);
    expect(across("Costs 100 coins", "Costs 250 coins")).toEqual([]);
    expect(across("Players get 50 coins", "Players get 100 coins")).toEqual([]);
  });

  test("either answer settles it, and rules off limits do not count", () => {
    const p = plan([system("pets", ["Players can equip 3 pets"]), system("shop", ["Players can equip 4 pets"])]);
    const options = found(p, "numbers")[0]?.options ?? [];
    expect(options.map((o) => o.changes)).toEqual([
      [{ type: "edit_rule", system: "shop", rule: "r1", text: "Players can equip 3 pets" }],
      [{ type: "edit_rule", system: "pets", rule: "r1", text: "Players can equip 4 pets" }],
    ]);
    expect(sameSystem("Players can equip 3 pets", "Players can equip 4 pets")).toHaveLength(1);
    const off = plan([system("pets", ["Players can equip 3 pets", rule("old", "Players can equip 4 pets", removed)])]);
    expect(keys(off, "numbers")).toEqual([]);
  });

  test("three rules that disagree make two problems", () => {
    expect(keys(plan([system("pets", [3, 4, 5].map((n) => `Players can equip ${n} pets`))]), "numbers")).toEqual(["numbers:pets/r1+pets/r2", "numbers:pets/r1+pets/r3"]);
  });
});

describe("a limit with no answer", () => {
  const eggsGivePets = [wire("eggs", "turns_into", "pets", { label: "hatch into" })];
  const limit = (text: string, others: string[] = [], wires = eggsGivePets) =>
    found(plan([system("pets", [text, ...others]), system("eggs"), system("coins")], wires), "limit");

  test.each([
    "The pet bag holds 50 pets",
    "The bag can hold up to 50",
    "Players can have at most 50 pets",
    "You can only carry 10 pets at once",
    "Each player can store twelve pets",
    "Players can't own more than 200 pets",
    "The pet limit is 1,000",
    "Pets are capped at 100",
    "There is room for 50 pets in the bag",
  ])("raised: %s", (text) => {
    expect(limit(text)).toMatchObject([{ key: "limit:pets/r1", kind: "look_into" }]);
  });

  test.each([
    "Players can equip up to 3 pets",
    "Players can have up to 3 pets active",
    "Players can trade at most 8 pets",
    "A chest holds 3 pets",
    "An egg holds 1 pet",
    "Pet speed is capped at 50",
    "The max level is 100",
    "Players can own up to 5 pets per day",
    "Pets have 3 lives",
    "The bag holds 50 pets and extras are sold",
  ])("fine: %s", (text) => {
    expect(limit(text)).toEqual([]);
  });

  test("silent once any rule says what happens, or when nothing gives more", () => {
    const text = "The pet bag holds 50 pets";
    expect(limit(text, ["Eggs cannot be opened with a full bag"])).toEqual([]);
    expect(limit(text, ["If you already have 50 pets, the weakest one is released"])).toEqual([]);
    expect(limit(text, ["Pets follow the player"])).toHaveLength(1);
    expect(limit(text, [], [wire("eggs", "boosts", "pets")])).toEqual([]);
    expect(limit(text, [], [wire("eggs", "gives", "pets", removed)])).toEqual([]);
  });

  test("the limit may live in another system", () => {
    const p = plan([system("bag", ["Holds 50 pets"]), system("pets"), system("eggs")], eggsGivePets);
    expect(found(p, "limit")).toMatchObject([{ key: "limit:bag/r1", about: [{ system: "bag" }, { system: "pets" }, { system: "eggs" }] }]);
  });

  test("answers add a rule that ends the problem and never replace the limit", () => {
    const p = plan([system("pets", ["The pet bag holds 50 pets"]), system("eggs")], eggsGivePets);
    const [problem] = found(p, "limit");
    expect(problem?.about.some((ref) => ref.rule)).toBe(false);
    expect(problem?.options).toHaveLength(2);
    for (const option of problem?.options ?? []) {
      const [change] = option.changes;
      if (change?.type !== "add_rule") throw new Error("expected a new rule");
      const after = structuredClone(p);
      after.systems[0]?.rules.push(rule(change.id, change.text));
      expect(keys(after, "limit")).toEqual([]);
    }
  });
});

test("keys survive rewording, renaming and a new order, and every option is a valid change", () => {
  const p = plan(
    [
      system("pets", ["The pet bag holds 50 pets", "Players can equip 3 pets"]), system("shop", ["Players can equip 4 pets"]),
      system("eggs"), system("coins"), system("trading", [], { when: "later" }), system("gone", undefined, removed),
    ],
    [
      wire("eggs", "gives", "pets"), wire("shop", "needs", "trading"), wire("eggs", "costs", "coins"), wire("eggs", "gives", "coins"),
      wire("eggs", "needs", "coins"), wire("coins", "needs", "eggs"), wire("shop", "gives", "gone"),
    ],
    { walkthroughs: [{ id: "w", rev: 1, name: "Shop", steps: [{ system: "shop", what: "" }, { system: "pets", what: "" }] }] },
  );
  const before = runChecks(p);
  expect(new Set(before.map((f) => f.key.split(":")[0]))).toEqual(new Set(["loop", "ship-needs-later", "off-limits", "numbers", "opposite", "limit", "no-step"]));
  for (const { options } of before) for (const option of options) validateChanges(p, option.changes, "human");

  const reworded = structuredClone(p);
  reworded.systems.reverse();
  reworded.wires.reverse();
  for (const s of reworded.systems) {
    if (s.id === "coins") s.name = "Gold";
    for (const r of s.rules) r.text = r.text.replace("The pet bag holds 50 pets", "Bag can hold up to 60 pets").replace("Players can equip", "You can equip up to");
  }
  expect(runChecks(reworded).map((f) => f.key).sort()).toEqual(before.map((f) => f.key).sort());
});

describe("syncProblems", () => {
  let root = "";
  let store: Store | undefined;
  afterEach(async () => {
    store?.dispose();
    store = undefined;
    if (root) await rm(root, { recursive: true, force: true });
    root = "";
  });

  const later = () => new Date("2026-05-01T00:00:00.000Z");

  async function open(systems: System[], wires: Wire[] = []): Promise<{ store: Store; sync(): Promise<Problem[]> }> {
    root = await mkdtemp(join(tmpdir(), "superwire-checks-"));
    const made = createStore(root);
    store = made;
    await made.create("Tidebreak");
    await made.update((draft) => {
      draft.systems.push(...systems);
      draft.wires.push(...wires);
    });
    return {
      store: made,
      async sync() {
        await syncProblems(made, later);
        return (await made.load()).problems;
      },
    };
  }
  const clash = () => [system("pets", ["Players can equip 3 pets", "Players can equip 4 pets"])];
  const setRule = (s: Store, id: Id, text: string) => s.update((draft) => {
    const target = draft.systems[0]?.rules.find((r) => r.id === id);
    if (target) target.text = text;
  });

  test("does nothing in a folder without a plan", async () => {
    root = await mkdtemp(join(tmpdir(), "superwire-checks-"));
    store = createStore(root);
    await syncProblems(store);
    expect(await store.exists()).toBe(false);
  });

  test("numbers follow on from the ones in use, and a second run writes nothing", async () => {
    const { store, sync } = await open(clash());
    await createHumanApi({ store }).openProblem({ kind: "look_into", title: "Mine", detail: "", about: [{ system: "pets" }] });
    const problems = await sync();
    expect(problems.map((p) => [p.no, p.source, p.status]).sort()).toEqual([[1, "human", "open"], [2, "check", "open"]]);
    let writes = 0;
    store.onChange(() => writes++);
    expect(await sync()).toEqual(problems);
    expect(writes).toBe(0);
  });

  test("problems that arrive with a number already in use get their own, the same on every computer", async () => {
    const problem = (id: Id, no: number): Problem =>
      ({ id, rev: 0, no, kind: "look_into", title: id, detail: "", about: [], options: [], source: "human", status: "open" });
    const { store, sync } = await open([]);
    await store.update((draft) => void draft.problems.push(problem("from-bob", 1), problem("older", 4), problem("from-ann", 1), problem("from-cat", 1)));
    const numbers = (problems: Problem[]) => Object.fromEntries(problems.map((p) => [p.id, p.no]));
    const fixed = await sync();
    expect(numbers(fixed)).toEqual({ "from-ann": 1, older: 4, "from-bob": 5, "from-cat": 6 });
    expect(await sync()).toEqual(fixed);
  });

  test("two runs at once raise a problem once", async () => {
    const { store, sync } = await open(clash());
    await Promise.all([syncProblems(store), syncProblems(store)]);
    expect(await sync()).toHaveLength(1);
  });

  test("an open problem follows the plan, clears by itself and comes back with the same number", async () => {
    const { store, sync } = await open(clash());
    const [first] = await sync();
    await setRule(store, "r2", "Players can equip 5 pets");
    const [reworded] = await sync();
    expect(reworded).toMatchObject({ id: first?.id, no: first?.no, title: "Two rules in Pets disagree: 3 or 5?" });
    expect(reworded?.options[1]?.changes).toMatchObject([{ rule: "r1", text: "Players can equip 5 pets" }]);
    await setRule(store, "r2", "Pets follow the player");
    expect(await sync()).toMatchObject([{ status: "settled", settled: { at: later().toISOString() } }]);
    await setRule(store, "r2", "Players can equip 9 pets");
    const back = await sync();
    expect(back).toMatchObject([{ id: first?.id, no: first?.no, status: "open" }]);
    expect(back[0]).not.toHaveProperty("settled");
  });

  test("what a person settled stays settled until one of its rules changes", async () => {
    const { store, sync } = await open(clash());
    const [problem] = await sync();
    // Their own words replace the first rule, and still clash with the second.
    await createHumanApi({ store }).settle(problem?.id ?? "", "Players can equip 6 pets");
    expect(await sync()).toMatchObject([{ status: "settled", settled: { answer: "Players can equip 6 pets" } }]);
    await store.update((draft) => {
      const pets = draft.systems[0];
      if (pets) pets.summary = "Something else changed";
    });
    expect(await sync()).toMatchObject([{ status: "settled" }]);
    await setRule(store, "r2", "Players can equip 7 pets");
    expect(await sync()).toMatchObject([{ no: problem?.no, status: "open" }]);
    await createHumanApi({ store }).settle(problem?.id ?? "", 0);
    expect(await sync()).toMatchObject([{ status: "settled" }]);
  });

  test("on another computer a settled problem stays settled", async () => {
    const { store, sync } = await open(clash());
    const [problem] = await sync();
    await createHumanApi({ store }).settle(problem?.id ?? "", "Players can equip 6 pets");
    await sync();
    await store.writeLocal("settled-checks.json", {});
    expect(await sync()).toMatchObject([{ status: "settled" }]);
    await setRule(store, "r2", "Players can equip 7 pets");
    expect(await sync()).toMatchObject([{ status: "open" }]);
  });
});
