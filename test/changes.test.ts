import { describe, expect, it } from "vitest";
import { applyChanges, offLimits, readReplaced, slug, systemsIn, touched, validateChanges } from "../src/core/changes";
import { SuperWireError } from "../src/shared/types";
import type { Change, DocSection, ErrorCode, Plan, Rule, System, Wire } from "../src/shared/types";

const AT = "2026-10-01T12:00:00.000Z";
const META = { by: "claude", at: AT };
const removed = { status: "removed", statusNote: { at: "2026-09-24T08:00:00.000Z", reason: "Scams ruined it." } } as const;
const onHold = { status: "on_hold", statusNote: { at: "2026-09-25T08:00:00.000Z", reason: "Waiting for art" } } as const;

const rule = (id: string, text: string, more: Partial<Rule> = {}): Rule =>
  ({ id, text, status: "active", build: "not_made", files: [], ...more });
const system = (id: string, name: string, more: Partial<System> = {}): System =>
  ({ id, rev: 3, name, when: "ship", status: "active", summary: `${name} summary`, why: "Fun", rules: [], ideas: [], ...more });
const wire = (id: string, from: string, to: string, more: Partial<Wire> = {}): Wire =>
  ({ id, rev: 2, from, to, effect: "costs", label: "buys", status: "active", build: "not_made", files: [], ...more });

function makePlan(): Plan {
  return {
    game: { rev: 1, name: "Pet Game", pitch: "", rules: [] },
    systems: [
      system("pets", "Pets", {
        rules: [
          rule("equip", "Players equip 3 pets.", { valid: { at: AT } }),
          rule("reroll", "Players can re-roll a pet!", removed),
          rule("skins", "Pets have skins", onHold),
        ],
      }),
      system("gold", "Gold", { rules: [rule("earn", "Quests give gold")] }),
      system("eggs", "Eggs"),
      system("trading", "Pet Trading", { ...removed, rules: [rule("swap", "Two players swap pets")] }),
    ],
    wires: [
      wire("gold-pets", "gold", "pets"),
      wire("eggs-pets", "eggs", "pets", { ...removed, effect: "turns_into", label: "hatch into" }),
      wire("pets-trading", "pets", "trading"),
    ],
    lessons: [], problems: [], walkthroughs: [], sections: [], submissions: [], notes: [], layout: {},
  };
}

const addSystem = (id: string, name: string): Change => ({ type: "add_system", id, name, summary: "", why: "", when: "ship" });
const addRule = (systemId: string, id: string, text: string): Change => ({ type: "add_rule", system: systemId, id, text });
const addWire = (more: Partial<Extract<Change, { type: "add_wire" }>> = {}): Change =>
  ({ type: "add_wire", id: "new-wire", from: "gold", to: "eggs", effect: "costs", label: "buys", ...more });
const addProblem = (changes: Change[]): Change =>
  ({ type: "add_problem", id: "clash", kind: "contradicts", title: "Clash", detail: "", about: [{ system: "pets", rule: "equip" }], options: [{ label: "Fix it", result: "", changes }] });
const report = (more: Partial<Extract<Change, { type: "report_build" }>> = {}): Change =>
  ({ type: "report_build", target: { system: "pets", rule: "equip" }, build: "connected", files: ["src/pets.lua"], ...more });

function refusal(changes: Change[], by: "agent" | "human" = "agent", plan = makePlan()): SuperWireError {
  try {
    validateChanges(plan, changes, by);
  } catch (error) {
    if (error instanceof SuperWireError) return error;
    throw error;
  }
  throw new Error("Expected the changes to be refused");
}

function applied(changes: Change[], plan = makePlan()): Plan {
  applyChanges(plan, changes, META);
  return plan;
}

const equip = (plan: Plan): Rule => plan.systems[0]!.rules[0]!;

describe("validateChanges", () => {
  it("lets later changes build on earlier ones without touching the plan", () => {
    const plan = makePlan();
    validateChanges(plan, [
      addSystem("shop", "Shop"),
      addRule("shop", "stock", "The shop sells 5 eggs"),
      { type: "edit_rule", system: "shop", rule: "stock", text: "The shop sells 6 eggs" },
      addWire({ from: "shop" }),
      { type: "edit_wire", wire: "new-wire", label: "sells" },
      report({ target: { wire: "new-wire" } }),
      { type: "add_walkthrough", id: "first-day", name: "First day", steps: [{ system: "shop", what: "Buy an egg" }] },
      { type: "add_lesson", id: "old-shop", appliesTo: { system: "shop", rule: "stock" }, failed: "a", why: "b", instead: "c" },
    ], "agent");
    expect(plan).toEqual(makePlan());
  });

  it("refuses the same changes in the wrong order and says which one is wrong", () => {
    const error = refusal([addRule("shop", "stock", "Sells eggs"), addSystem("shop", "Shop")]);
    expect(error.code).toBe("not_found");
    expect(error.message).toContain("Change 1 (add_rule)");
  });

  const bad: [string, ErrorCode, Change[]][] = [
    ["nothing at all", "invalid", []],
    ["an id that could leave the folder", "invalid", [addSystem("../shop", "Shop")]],
    ["an id that is too long", "invalid", [addSystem("a".repeat(65), "Shop")]],
    ["the id that stands for the game", "invalid", [addSystem("game", "Shop")]],
    ["a used system id", "exists", [addSystem("pets", "Shop")]],
    ["a system with a wire's id", "exists", [addSystem("gold-pets", "Shop")]],
    ["the same new id twice", "exists", [addSystem("shop", "Shop"), addSystem("shop", "Store")]],
    ["a used rule id", "exists", [addRule("pets", "equip", "New")]],
    ["a used problem id", "exists", [addProblem([]), addProblem([])]],
    ["a blank name", "invalid", [addSystem("shop", "  ")]],
    ["a blank rule", "invalid", [{ type: "edit_rule", system: "pets", rule: "equip", text: "" }]],
    ["an edit without new values", "invalid", [{ type: "edit_system", system: "pets" }]],
    ["a missing rule", "not_found", [{ type: "edit_rule", system: "pets", rule: "nope", text: "New" }]],
    ["a wire to nowhere", "not_found", [addWire({ to: "nope" })]],
    ["a wire to itself", "invalid", [addWire({ to: "gold" })]],
    ["a walkthrough through a missing system", "not_found", [{ type: "add_walkthrough", id: "w", name: "W", steps: [{ system: "nope", what: "Go" }] }]],
    ["a lesson about a missing rule", "not_found", [{ type: "add_lesson", id: "l", appliesTo: { system: "pets", rule: "nope" }, failed: "a", why: "b", instead: "c" }]],
    ["a passed test for something not made", "invalid", [report({ build: "not_made", testPassed: { at: AT } })]],
    ["a passed test without a real time", "invalid", [report({ testPassed: { at: "just now" } })]],
  ];
  it.each(bad)("refuses %s", (_name, code, changes) => {
    expect(refusal(changes, "agent").code).toBe(code);
    expect(refusal(changes, "human").code).toBe(code);
  });

  it("lets only a person open a problem about the whole game", () => {
    const problem: Change = { type: "add_problem", id: "p", kind: "look_into", title: "P", detail: "", about: [] };
    expect(refusal([problem], "agent").code).toBe("invalid");
    expect(() => validateChanges(makePlan(), [problem], "human")).not.toThrow();
  });

  it.each(["", "/etc/passwd", "C:/game/a.lua", "c:a.lua", "../a.lua", "src/../../a.lua", "src/.. /a.lua", "src\\a.lua", "./a.lua", "src//a.lua"])(
    "refuses the linked file %j", (file) => {
      expect(refusal([report({ files: ["src/ok.lua", file] })]).code).toBe("invalid");
    });

  it("accepts ordinary linked files, including names with dots and spaces", () => {
    validateChanges(makePlan(), [report({ files: ["src/pets.lua", ".github/a.yml", "My Game/a..b.lua"] })], "agent");
  });
});

describe("changes inside a problem's answers", () => {
  it.each<[string, ErrorCode, Change[]]>([
    ["a missing item", "not_found", [addRule("nope", "a", "New")]],
    ["an off-limits item", "off_limits", [addRule("trading", "a", "New")]],
    ["a removed rule brought back", "off_limits", [addRule("eggs", "a", "Players can reroll a pet")]],
    ["a problem nested deeper", "off_limits", [{ ...addProblem([addSystem("swap", "pet trading")]), id: "inner" } as Change]],
    ["a build report, which would skip the claim and file stamps", "invalid", [report({ testPassed: { at: AT } })]],
  ])("refuses %s", (_name, code, changes) => {
    const error = refusal([addProblem(changes)]);
    expect(error.code).toBe(code);
    expect(error.message).toContain('Answer "Fix it"');
  });

  it("checks each answer on its own, on top of the earlier changes", () => {
    const answer = { label: "Add it", result: "", changes: [addRule("shop", "stock", "Sells eggs")] };
    const problem = { ...addProblem([]), options: [answer, { ...answer, label: "Add it too" }] } as Change;
    validateChanges(makePlan(), [addSystem("shop", "Shop"), problem, addRule("shop", "stock", "Sells pets")], "agent");
  });
});

describe("off limits", () => {
  const touching: [string, Change][] = [
    ["editing a removed system", { type: "edit_system", system: "trading", summary: "New" }],
    ["adding a rule to a removed system", addRule("trading", "new", "New")],
    ["editing an active rule of a removed system", { type: "edit_rule", system: "trading", rule: "swap", text: "New" }],
    ["adding an idea to a removed system", { type: "add_idea", system: "trading", text: "New" }],
    ["a handoff on a removed system", { type: "set_handoff", system: "trading", text: "New" }],
    ["editing a rule on hold", { type: "edit_rule", system: "pets", rule: "skins", text: "New" }],
    ["reporting on a rule on hold", report({ target: { system: "pets", rule: "skins" } })],
    ["reporting on a removed wire", report({ target: { wire: "eggs-pets" } })],
    ["editing a removed wire", { type: "edit_wire", wire: "eggs-pets", detail: "New" }],
    ["reporting on a wire to a removed system", report({ target: { wire: "pets-trading" } })],
    ["a new wire to a removed system", addWire({ to: "trading" })],
    ["a lesson about a removed system", { type: "add_lesson", id: "l", appliesTo: { system: "trading" }, failed: "a", why: "b", instead: "c" }],
    ["a walkthrough through a removed system", { type: "add_walkthrough", id: "w", name: "W", steps: [{ system: "trading", what: "Swap" }] }],
    ["a problem about a removed system", { type: "add_problem", id: "p", kind: "look_into", title: "P", detail: "", about: [{ system: "trading" }] }],
  ];
  const recreating: [string, Change][] = [
    ["a system with the removed id", addSystem("trading", "Something else")],
    ["a system with the removed name", addSystem("swap-hub", "pet-trading!")],
    ["a rename to the removed name", { type: "edit_system", system: "eggs", name: "PET  TRADING" }],
    ["a rule with the removed id", addRule("pets", "reroll", "Something else")],
    ["a rule with the removed text", addRule("pets", "reroll-2", "players can REROLL a pet")],
    ["a rule with the removed text in another system", addRule("eggs", "reroll", "Players can re-roll a pet")],
    ["a rule from a removed system", addRule("pets", "swap", "Two players swap pets.")],
    ["an edit to the removed text", { type: "edit_rule", system: "gold", rule: "earn", text: "Players can re-roll a pet" }],
    ["a game rule with the removed text", { type: "add_game_rule", text: "Players can re-roll a pet" }],
    ["an idea with the removed text", { type: "add_idea", system: "pets", text: "Players can re-roll a pet" }],
    ["a wire with the removed id", addWire({ id: "eggs-pets" })],
    ["the removed wire under a new id", addWire({ from: "eggs", to: "pets", effect: "gives", label: "Hatch into" })],
    ["a wire labelled with the removed text", addWire({ label: "Players can re-roll a pet" })],
    ["a wire relabelled with the removed name", { type: "edit_wire", wire: "gold-pets", label: "Pet trading" }],
    ["a wire detail with the removed text", addWire({ detail: "Players can re-roll a pet." })],
    ["a walkthrough with the removed id", { type: "add_walkthrough", id: "trading", name: "W", steps: [{ system: "pets", what: "Hatch" }] }],
    ["a walkthrough with the removed name", { type: "add_walkthrough", id: "w", name: "Pet Trading", steps: [{ system: "pets", what: "Hatch" }] }],
    ["a walkthrough step with the removed text", { type: "add_walkthrough", id: "w", name: "W", steps: [{ system: "pets", what: "Two players swap pets" }] }],
    ["the removed name with an invisible character", addSystem("swap-hub", "Pet Trading\uFE0F")],
    ["the removed name with invisible letters and joiners", addSystem("swap-hub", "Pet\u3164 Tra\u034Fd\u200Ding")],
    ["the removed wire with a new label", addWire({ from: "eggs", to: "pets", effect: "turns_into", label: "become" })],
  ];

  it.each([...touching, ...recreating])("refuses an agent %s, with the date and reason", (_name, change) => {
    const error = refusal([change]);
    expect(error.code).toBe("off_limits");
    expect(error.message).toMatch(/was removed on 2026-09-24\. Reason: Scams ruined it\.|on hold since 2026-09-25\. Reason: Waiting for art\./);
  });

  it("matches a removed name with an emoji, however the emoji is written", () => {
    const plan = makePlan();
    plan.systems.push(system("duels", "\u2694\uFE0F Duels", removed), system("one", "1\uFE0F\u20E3 Lane", removed));
    for (const name of ["Duels", "\u2694 Duels", "\u2694\uFE0F Duels", "1 Lane"]) expect(refusal([addSystem("again", name)], "agent", plan).code, name).toBe("off_limits");
    // Accents people can see still make a different word.
    validateChanges(plan, [addSystem("again", "Du\u00E9ls")], "agent");
  });

  it("catches an edit that turns an active wire into a removed one", () => {
    const plan = makePlan();
    plan.wires.push(wire("eggs-help", "eggs", "pets", { effect: "boosts", label: "help" }));
    expect(refusal([{ type: "edit_wire", wire: "eggs-help", label: "hatch into" }], "agent", plan).code).toBe("off_limits");
    validateChanges(plan, [{ type: "edit_wire", wire: "eggs-help", detail: "A little" }], "agent");
  });

  it("does not hold a person back, except for ids already in use", () => {
    validateChanges(makePlan(), touching.map(([, change]) => change), "human");
    validateChanges(makePlan(), [addSystem("swap-hub", "Pet Trading"), addRule("pets", "reroll-2", "Players can re-roll a pet!")], "human");
    expect(refusal([addSystem("trading", "Trading")], "human").code).toBe("exists");
  });

  it("allows similar items that are not the removed one", () => {
    validateChanges(makePlan(), [
      addSystem("auction", "Auction House"),
      addRule("eggs", "reroll", "Eggs can be warmed"),
      addWire({ from: "gold", to: "eggs", effect: "gives", label: "hatch into" }),
    ], "agent");
  });

  it("never treats text without letters or numbers as the same", () => {
    const plan = makePlan();
    plan.systems[0]!.rules.push(rule("odd", "???", removed));
    validateChanges(plan, [addRule("pets", "odd-2", "!!!")], "agent");
  });

  it("allows a punctuation fix on an active rule that shares its words with a removed one", () => {
    const plan = makePlan();
    plan.systems[0]!.rules.push(rule("again", "Players can re-roll a pet"));
    validateChanges(plan, [{ type: "edit_rule", system: "pets", rule: "again", text: "Players can re-roll a pet." }], "agent");
  });

  it("reads the reason from the item, then from its system", () => {
    const plan = makePlan();
    expect(offLimits(plan, { kind: "rule", system: "pets", rule: "skins" })).toEqual(onHold.statusNote);
    expect(offLimits(plan, { kind: "rule", system: "trading", rule: "swap" })).toEqual(removed.statusNote);
    expect(offLimits(plan, { kind: "wire", wire: "pets-trading" })).toEqual(removed.statusNote);
    expect(offLimits(plan, { kind: "rule", system: "pets", rule: "equip" })).toBeNull();
    expect(offLimits(plan, { kind: "system", system: "pets" })).toBeNull();
  });
});

describe("applyChanges", () => {
  it("clears valid and proof only when the text is new", () => {
    const plan = makePlan();
    Object.assign(equip(plan), { build: "proven", proof: { kind: "test", by: "claude", at: AT }, files: ["src/pets.lua"] });
    expect(equip(applied([{ type: "edit_rule", system: "pets", rule: "equip", text: "Players equip 3 pets." }], plan))).toMatchObject({ valid: { at: AT }, build: "proven" });
    const changed = equip(applied([{ type: "edit_rule", system: "pets", rule: "equip", text: "Players equip 4 pets." }], plan));
    expect(changed).toMatchObject({ text: "Players equip 4 pets.", build: "connected", files: ["src/pets.lua"] });
    expect(changed).not.toHaveProperty("valid");
    expect(changed).not.toHaveProperty("proof");
  });

  it("only changes the fields an edit names, and an empty optional field clears it", () => {
    const plan = makePlan();
    plan.systems[0]!.icon = "cat";
    applied([{ type: "edit_system", system: "pets", summary: "New", icon: "" }], plan);
    expect(plan.systems[0]).toMatchObject({ name: "Pets", summary: "New", why: "Fun", when: "ship" });
    expect(plan.systems[0]).not.toHaveProperty("icon");
  });

  it("starts new items as active and not made, whatever else is in the change", () => {
    const sneaky = { ...addRule("pets", "new", "New"), valid: { at: AT }, build: "proven" } as unknown as Change;
    expect(applied([sneaky]).systems[0]!.rules.at(-1)).toEqual(rule("new", "New"));
  });

  it("turns a passed test into test proof and clears an old change warning", () => {
    const plan = makePlan();
    Object.assign(equip(plan), { build: "connected", stale: { at: AT, file: "src/pets.lua" } });
    const tested = "2026-09-30T10:00:00.000Z";
    applied([report({ testPassed: { at: tested, note: "12 checks" } })], plan);
    expect(equip(plan)).toMatchObject({
      build: "proven", proof: { kind: "test", by: "claude", at: tested, note: "12 checks" },
      files: ["src/pets.lua"], reported: { by: "claude", at: AT },
    });
    expect(equip(plan)).not.toHaveProperty("stale");
  });

  it("drops old proof when new work arrives untested, and keeps the change warning", () => {
    const plan = makePlan();
    const stale = { at: AT, file: "src/pets.lua" };
    Object.assign(equip(plan), { build: "proven", proof: { kind: "human", by: "human", at: AT }, stale });
    applied([report()], plan);
    expect(equip(plan)).toMatchObject({ build: "connected", stale });
    expect(equip(plan)).not.toHaveProperty("proof");
  });

  it("numbers problems after the highest one and records who raised them", () => {
    const plan = makePlan();
    applied([addProblem([]), { ...addProblem([]), id: "second" } as Change], plan);
    plan.problems[0]!.no = 7;
    applied([{ ...addProblem([]), id: "third" } as Change], plan);
    expect(plan.problems.map((p) => p.no)).toEqual([7, 2, 8]);
    expect(plan.problems[2]).toMatchObject({ source: "claude", status: "open" });
  });

  it("does not share objects with the submission it came from", () => {
    const change = addProblem([addRule("pets", "a", "A")]);
    const plan = applied([change]);
    plan.problems[0]!.options[0]!.label = "Edited";
    expect(change).toEqual(addProblem([addRule("pets", "a", "A")]));
  });
});

describe("touched", () => {
  it("names each edited item once and leaves out new or missing ones", () => {
    expect(touched(makePlan(), [
      addSystem("shop", "Shop"),
      addRule("shop", "stock", "Sells eggs"),
      addRule("pets", "a", "A"),
      { type: "set_handoff", system: "pets", text: "Done" },
      report({ target: { wire: "gold-pets" } }),
      { type: "add_game_rule", text: "Be kind" },
      { type: "add_idea", system: "nope", text: "Hm" },
      addWire(),
    ])).toEqual(["pets", "gold-pets", "game"]);
  });
});

describe("systemsIn", () => {
  it("names both ends of a wire and every step of a walkthrough, but nothing for the whole game", () => {
    const plan = makePlan();
    const [first] = plan.wires;
    expect([...systemsIn(plan, [{ type: "edit_wire", wire: first!.id, label: "pays" }])]).toEqual([first!.from, first!.to]);
    const steps = [{ system: "pets", what: "Hatch" }, { system: "coins", what: "Earn" }, { system: "pets", what: "Merge" }];
    expect([...systemsIn(plan, [{ type: "add_walkthrough", id: "loop", name: "Loop", steps }])]).toEqual(["pets", "coins"]);
    expect([...systemsIn(plan, [{ type: "add_game_rule", text: "No ads" }])]).toEqual([]);
  });
});

describe("readReplaced", () => {
  it("saves the current text of every edited field, and nothing for new items", () => {
    expect(readReplaced(makePlan(), [
      { type: "edit_system", system: "pets", name: "Animals", icon: "dog" },
      { type: "edit_rule", system: "pets", rule: "equip", text: "First" },
      { type: "edit_rule", system: "pets", rule: "equip", text: "Second" },
      { type: "edit_wire", wire: "gold-pets", label: "pays for" },
      addRule("pets", "new", "New"),
      { type: "edit_rule", system: "pets", rule: "new", text: "Newer" },
    ])).toEqual({ "pets.name": "Pets", "pets.icon": "", "pets/equip.text": "Players equip 3 pets.", "gold-pets.label": "buys" });
  });

  it("saves the text of the rule a report is about", () => {
    expect(readReplaced(makePlan(), [report(), report({ target: { wire: "gold-pets" } })])).toEqual({ "pets/equip.text": "Players equip 3 pets." });
  });
});

describe("slug", () => {
  it.each([
    ["Pet Trading!", [], "pet-trading"],
    ["  Café & Crème ", [], "cafe-creme"],
    ["Pets", ["pets", "pets-2"], "pets-3"],
    ["???", [], "item"],
    ["Game", [], "game-2"],
    ["Con!", ["con-2"], "con-3"],
    ["LPT1", [], "lpt1-2"],
    ["a".repeat(80), ["a".repeat(64)], `${"a".repeat(62)}-2`],
    [`${"a".repeat(63)} b`, [], "a".repeat(63)],
  ])("turns %j with %j taken into %j", (text, taken, id) => {
    expect(slug(text, taken)).toBe(id);
  });
});

describe("the game document", () => {
  const section = (id: string, title: string, more: Partial<DocSection> = {}): DocSection =>
    ({ id, rev: 2, title, order: 1, text: "Old words.", edited: { by: "human", at: AT }, ...more });
  const written = (): Plan => ({ ...makePlan(), sections: [
    section("pets-text", "Pets", { system: "pets" }), section("swap-text", "Trading", { system: "trading", order: 2 }),
  ] });
  const refusal = (changes: Change[], plan = written()) => {
    try { validateChanges(plan, changes, "agent"); } catch (error) { return (error as SuperWireError).code; }
    return null;
  };
  const add = (more: Partial<Extract<Change, { type: "add_section" }>> = {}): Change => ({ type: "add_section", id: "gold-text", title: "Gold", text: "Gold shines.", ...more });

  it("adds a section under another one and edits it, in the same words the panel uses", () => {
    const plan = written();
    const changes: Change[] = [add({ system: "gold", after: "pets-text", text: "# Big\r\n\r\n* one\n* two" }), { type: "edit_section", section: "pets-text", below: "After the rules." }];
    validateChanges(plan, changes, "agent");
    expect(touched(plan, changes)).toEqual(["pets-text"]);
    expect([...systemsIn(plan, changes)].sort()).toEqual(["gold", "pets"]);
    expect(readReplaced(plan, changes)).toEqual({ "pets-text.below": "" });
    applyChanges(plan, changes, META);
    expect(plan.sections.map((s) => s.id)).toEqual(["pets-text", "gold-text", "swap-text"]);
    expect(plan.sections[1]).toMatchObject({ order: 1.5, text: "### Big\n\n- one\n- two", edited: { by: "claude", at: AT } });
    expect(plan.sections[0]).toMatchObject({ text: "Old words.", below: "After the rules." });
  });

  it("gives every section its own place when there is no room left between two", () => {
    const plan = written();
    plan.sections[1]!.order = 1;
    applyChanges(plan, [add({ after: "pets-text" })], META);
    expect(plan.sections.map((s) => s.order)).toEqual([1, 2, 3]);
  });

  it("refuses agents a second section about a system, one about something off limits, and removed things in other words", () => {
    expect(refusal([add({ system: "pets" })])).toBe("exists");
    expect(refusal([add({ id: "gold" })])).toBe("exists");
    expect(refusal([add({ system: "trading" })])).toBe("off_limits");
    expect(refusal([{ type: "edit_section", section: "swap-text", text: "Swap away." }])).toBe("off_limits");
    expect(refusal([add({ text: "Nice game.\n\n- **Players** can re-roll a pet" })])).toBe("off_limits");
    expect(refusal([add({ after: "nowhere" })])).toBe("not_found");
    expect(refusal([add({ title: " " })])).toBe("invalid");
    expect(refusal([add()])).toBeNull();
  });

  it("lets an agent keep a line the person wrote about something removed", () => {
    const plan = written();
    plan.sections[0]!.text = "Players can re-roll a pet";
    expect(refusal([{ type: "edit_section", section: "pets-text", text: "Players can re-roll a pet\n\nAnd more." }], plan)).toBeNull();
  });
});
