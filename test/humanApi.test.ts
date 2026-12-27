import { beforeEach, expect, test } from "vitest";
import { createHumanApi } from "../src/core/humanApi";
import { placeSystems } from "../src/core/layout";
import { createLinkedFiles } from "../src/core/linkedFiles";
import type { FileStamp, HumanApi, Id, LocalStore, Plan, Rule, Submission, System, Wire } from "../src/shared/types";

const NOW = "2026-01-02T03:04:05.000Z";
const SENT = "2026-01-01T00:00:00.000Z";

const rule = (id: Id, more: Partial<Rule> = {}): Rule =>
  ({ id, text: `Rule ${id}`, status: "active", build: "not_made", files: [], ...more });
const system = (id: Id, rules: Rule[], more: Partial<System> = {}): System =>
  ({ id, rev: 1, name: id.toUpperCase(), when: "ship", status: "active", summary: "", why: "", rules, ideas: [], ...more });
const wire = (id: Id, from: Id, to: Id, more: Partial<Wire> = {}): Wire =>
  ({ id, rev: 1, from, to, effect: "gives", label: "feeds", status: "active", build: "not_made", files: [], ...more });
const proven = { build: "proven", files: ["src/pets.lua"], proof: { kind: "test", by: "claude", at: SENT }, reported: { by: "claude", at: SENT } } as const;
const waiting = (id: Id, more: Partial<Submission>): Submission =>
  ({ id, kind: "change", by: "claude", at: SENT, title: `Work ${id}`, basedOn: {}, changes: [], replaces: {}, lookAt: [], status: "waiting", ...more });

interface MemoryStore extends LocalStore {
  plan: Plan;
  archived: { kind: string; item: unknown }[];
}

/** Behaves like the real store where humanApi depends on it: a throwing mutate changes nothing. */
function memoryStore(): MemoryStore {
  const local = new Map<string, unknown>();
  const store: MemoryStore = {
    root: "memory",
    archived: [],
    plan: {
      game: { rev: 1, name: "Game", pitch: "", rules: [] },
      systems: [
        system("pets", [rule("equip", { ...structuredClone(proven), files: [...proven.files], text: "Equip 3 pets", valid: { at: SENT } }), rule("merge")], { ideas: ["one", "two"] }),
        system("eggs", [rule("hatch")]),
      ],
      wires: [wire("eggs-pets", "eggs", "pets", { ...structuredClone(proven), files: [...proven.files] })],
      lessons: [{ id: "old", rev: 1, appliesTo: "game", failed: "a", why: "b", instead: "c", by: "claude", at: SENT }],
      problems: [], walkthroughs: [], sections: [], submissions: [], notes: [], layout: {},
    },
    exists: async () => true,
    create: async () => undefined,
    load: async () => structuredClone(store.plan),
    async update(mutate) {
      const draft = structuredClone(store.plan);
      const result = mutate(draft);
      const approved = draft.submissions.filter((s) => s.status === "approved");
      draft.submissions = draft.submissions.filter((s) => s.status !== "approved");
      for (const kind of ["submissions", "notes"] as const) {
        const items: { id: Id }[] = store.plan[kind];
        for (const item of items) if (!draft[kind].some((left) => left.id === item.id)) store.archived.push({ kind, item: approved.find((s) => s.id === item.id) ?? item });
      }
      store.plan = draft;
      return result;
    },
    async archive(kind, id) {
      const items: { id: Id }[] = store.plan[kind];
      const index = items.findIndex((item) => item.id === id);
      if (index < 0) throw new Error(`${kind}/${id} is not there`);
      store.archived.push({ kind, item: items.splice(index, 1)[0] });
    },
    readLocal: async <T>(name: string, fallback: T) => (local.has(name) ? structuredClone(local.get(name)) as T : fallback),
    updateLocal: async <T>(name: string, fallback: T, change: (value: T, plan: Plan) => T) =>
      store.writeLocal(name, change(await store.readLocal(name, fallback), await store.load())),
    writeLocal: async (name, value) => void local.set(name, structuredClone(value)),
    outsideEdits: async () => [],
    acceptOutsideEdit: async () => undefined,
    revertOutsideEdit: async () => undefined,
    onChange: () => () => undefined,
    dispose: () => undefined,
  };
  return store;
}

let store: MemoryStore;
let api: HumanApi;
beforeEach(() => {
  store = memoryStore();
  api = createHumanApi({ store, now: () => new Date(NOW) });
});

const getRule = (systemId: Id, ruleId: Id) => store.plan.systems.find((s) => s.id === systemId)!.rules.find((r) => r.id === ruleId)!;
const EQUIP = { kind: "rule", system: "pets", rule: "equip" } as const;
const editEquip = (text: string) => ({ type: "edit_rule", system: "pets", rule: "equip", text }) as const;

test("approve applies every change, clears valid and archives the submission", async () => {
  store.plan.submissions = [waiting("s1", {
    changes: [editEquip("Equip 5 pets"), { type: "add_idea", system: "eggs", text: "Golden egg" }],
    replaces: { "pets/equip.text": "Equip 3 pets" },
  })];
  await api.approve("s1");
  expect(getRule("pets", "equip").text).toBe("Equip 5 pets");
  expect(getRule("pets", "equip").valid).toBeUndefined();
  expect(store.plan.systems[1]!.ideas).toEqual(["Golden egg"]);
  expect(store.plan.submissions).toEqual([]);
  expect(store.archived[0]!.item).toMatchObject({ id: "s1", status: "approved", decided: { at: NOW } });
});

test("approve refuses and changes nothing when the replaced text is different now", async () => {
  store.plan.submissions = [waiting("s1", {
    changes: [{ type: "add_idea", system: "eggs", text: "Golden egg" }, editEquip("Equip 5 pets")],
    replaces: { "pets/equip.text": "Equip 3 pets" },
  })];
  await api.edit([editEquip("Equip 4 pets")]);
  const before = structuredClone(store.plan);
  await expect(api.approve("s1")).rejects.toMatchObject({
    code: "stale_revision", message: expect.stringMatching(/a rule of PETS: was "Equip 3 pets", now "Equip 4 pets"/),
  });
  expect(store.plan).toEqual(before);
  expect(store.archived).toEqual([]);
});

test("approve changes nothing when a later change is no longer allowed", async () => {
  store.plan.submissions = [waiting("s1", {
    changes: [{ type: "add_idea", system: "eggs", text: "Golden egg" }, { type: "add_rule", system: "pets", id: "trade", text: "Trade" }],
  })];
  await api.setStatus({ kind: "system", system: "pets" }, "on_hold", "Later");
  const before = structuredClone(store.plan);
  await expect(api.approve("s1")).rejects.toMatchObject({ code: "off_limits" });
  expect(store.plan).toEqual(before);
});

test("reject needs a reason, keeps it where agents can read it and leaves the plan alone", async () => {
  store.plan.submissions = [waiting("s1", { changes: [editEquip("Equip 5 pets")] })];
  await expect(api.reject("s1", "  ")).rejects.toMatchObject({ code: "invalid" });
  expect(store.plan.submissions[0]!.status).toBe("waiting");
  await api.reject("s1", "Too many pets");
  expect(getRule("pets", "equip").text).toBe("Equip 3 pets");
  expect(store.plan.submissions).toMatchObject([{ id: "s1", status: "rejected", decided: { at: NOW, reason: "Too many pets" } }]);
  expect(store.archived).toEqual([]);
});

test("approving newer work on the same system puts its old rejections away, and no others", async () => {
  const idea = (id: Id, system: Id, more: Partial<Submission> = {}) => waiting(id, { changes: [{ type: "add_idea", system, text: `Idea ${id}` }], ...more });
  store.plan.submissions = [idea("pets-old", "pets"), idea("eggs-old", "eggs"), idea("pets-later", "pets", { at: "2026-01-01T09:00:00.000Z" }), idea("pets-new", "pets", { at: "2026-01-01T08:00:00.000Z" })];
  for (const id of ["pets-old", "eggs-old", "pets-later"]) await api.reject(id, "No");
  await api.approve("pets-new");
  expect(store.plan.submissions.map((s) => s.id)).toEqual(["eggs-old", "pets-later"]);
  expect(store.archived.map(({ item }) => (item as Submission).id).sort()).toEqual(["pets-new", "pets-old"]);
});

test("a report is refused once the rule it was tested against says something else", async () => {
  store.plan.submissions = [waiting("s1", { kind: "report", changes: [{ type: "report_build", target: { system: "pets", rule: "equip" }, build: "connected", files: [], testPassed: { at: SENT } }], replaces: { "pets/equip.text": "Equip 3 pets" } })];
  await api.edit([editEquip("Equip 4 pets")]);
  await expect(api.approve("s1")).rejects.toMatchObject({ code: "stale_revision" });
  expect(getRule("pets", "equip")).toMatchObject({ build: "connected", files: ["src/pets.lua"] });
  expect(getRule("pets", "equip")).not.toHaveProperty("proof");
});

const reportOn = (id: Id, at: string, more: Partial<Submission> = {}) => waiting(id, {
  kind: "report", at, replaces: { "pets/equip.text": "Equip 3 pets" },
  changes: [{ type: "report_build", target: { system: "pets", rule: "equip" }, build: "connected", files: [id] }, { type: "set_handoff", system: "pets", text: `Handoff ${id}` }], ...more,
});

test("an older report cannot put back what a newer one replaced", async () => {
  store.plan.submissions = [reportOn("old", "2026-01-01T08:00:00.000Z"), reportOn("new", "2026-01-01T09:00:00.000Z")];
  await api.approve("new");
  const before = structuredClone(store.plan);
  await expect(api.approve("old")).rejects.toMatchObject({ code: "stale_revision", message: expect.stringContaining('newer report about "Equip 3 pets"') });
  expect(store.plan).toEqual(before);
  expect(getRule("pets", "equip").files).toEqual(["new"]);
});

test("an older report about something else still counts, without its old handoff", async () => {
  const merge = { type: "report_build", target: { system: "pets", rule: "merge" }, build: "connected", files: ["merge"] } as const;
  store.plan.submissions = [
    reportOn("old", "2026-01-01T08:00:00.000Z", { replaces: { "pets/merge.text": "Rule merge" }, changes: [{ ...merge, files: ["merge"] }, { type: "set_handoff", system: "pets", text: "Handoff old" }] }),
    reportOn("new", "2026-01-01T09:00:00.000Z"),
  ];
  await api.approve("new");
  await api.approve("old");
  expect(getRule("pets", "merge")).toMatchObject({ build: "connected", files: ["merge"] });
  expect(store.plan.systems[0]!.handoff?.text).toBe("Handoff new");
});

test.each([[false, "proven"], [true, "connected"]])("a tested report approved after waiting: file edited %s ends up %s", async (edited, build) => {
  const files: Record<string, FileStamp> = { "src/merge.lua": { mtimeMs: 1, size: 1 }, "src/pets.lua": { mtimeMs: 1, size: 1 } };
  const linked = createLinkedFiles(store, async (file) => files[file] ?? null, () => new Date(NOW));
  store.plan.submissions = [waiting("s1", {
    kind: "report",
    changes: [{ type: "report_build", target: { system: "pets", rule: "merge" }, build: "connected", files: ["src/merge.lua"], testPassed: { at: SENT } }],
    replaces: { "pets/merge.text": "Rule merge" },
  })];
  await linked.stamp("s1", ["src/merge.lua"]);
  if (edited) files["src/merge.lua"] = { mtimeMs: 2, size: 1 };
  await linked.check();
  await api.approve("s1");
  await linked.check();
  const merge = getRule("pets", "merge");
  expect(merge.build).toBe(build);
  expect(merge.stale).toEqual(edited ? { at: NOW, file: "src/merge.lua" } : undefined);
});

test.each(["on_hold", "removed"] as const)("%s needs a reason and records it", async (status) => {
  for (const reason of [undefined, " "]) {
    await expect(api.setStatus(EQUIP, status, reason)).rejects.toMatchObject({ code: "invalid" });
  }
  expect(getRule("pets", "equip").status).toBe("active");
  await api.setStatus(EQUIP, status, " Not fun ");
  expect(getRule("pets", "equip")).toMatchObject({ status, statusNote: { at: NOW, reason: "Not fun" }, build: "proven" });
});

test("reopening clears the note, and resets the build only after a removal", async () => {
  await api.setStatus(EQUIP, "on_hold", "Later");
  await api.setStatus(EQUIP, "active");
  expect(getRule("pets", "equip")).toMatchObject({ status: "active", build: "proven", proof: proven.proof });
  expect(getRule("pets", "equip")).not.toHaveProperty("statusNote");

  await api.setStatus(EQUIP, "removed", "Not fun");
  await api.setStatus(EQUIP, "active");
  expect(getRule("pets", "equip")).toEqual({ id: "equip", text: "Equip 3 pets", valid: { at: SENT }, status: "active", build: "not_made", files: [] });
});

test("reopening a removed system resets what was built in it and connected to it", async () => {
  const pets = { kind: "system", system: "pets" } as const;
  await api.setStatus(pets, "removed", "Cut");
  await api.setStatus(pets, "on_hold", "Maybe");
  expect(getRule("pets", "equip").build).toBe("not_made");
  expect(store.plan.wires[0]!.build).toBe("not_made");
});

test("confirm proves a rule or wire, clears stale, and refuses anything off limits", async () => {
  Object.assign(getRule("pets", "merge"), { build: "connected", stale: { at: SENT, file: "src/merge.lua" } });
  await api.confirm({ kind: "rule", system: "pets", rule: "merge" }, "studio", "Looks right");
  expect(getRule("pets", "merge")).toMatchObject({ build: "proven", proof: { kind: "studio", by: "human", at: NOW, note: "Looks right" } });
  expect(getRule("pets", "merge")).not.toHaveProperty("stale");

  await expect(api.confirm({ kind: "system", system: "pets" }, "human")).rejects.toMatchObject({ code: "invalid" });
  await api.setStatus({ kind: "system", system: "eggs" }, "on_hold", "Later");
  await expect(api.confirm({ kind: "wire", wire: "eggs-pets" }, "human")).rejects.toMatchObject({ code: "off_limits" });
});

test("mark sets and clears Valid on a rule only", async () => {
  await api.mark({ system: "pets", rule: "merge" }, "valid");
  expect(getRule("pets", "merge").valid).toEqual({ at: NOW });
  await api.mark({ system: "pets", rule: "merge" }, null);
  expect(getRule("pets", "merge")).not.toHaveProperty("valid");
  await expect(api.mark({ system: "pets" }, "valid")).rejects.toMatchObject({ code: "invalid" });
});

const problem = (about: { system: Id; rule?: Id }[]) => ({ kind: "contradicts", title: "Same title", detail: "", about }) as const;

test("problem numbers are not reused after settling, and titles may repeat", async () => {
  const first = await api.openProblem(problem([{ system: "pets", rule: "equip" }]));
  await api.settle(first.id, "Equip 4 pets");
  const second = await api.openProblem(problem([{ system: "pets" }]));
  expect([first.no, second.no]).toEqual([1, 2]);
  expect(second.id).not.toBe(first.id);
  expect(second).toMatchObject({ source: "human", status: "open" });
});

test("settling with own text replaces the first rule, or adds one when no rule is named", async () => {
  const first = await api.openProblem(problem([{ system: "eggs" }, { system: "pets", rule: "equip" }]));
  await api.settle(first.id, "Equip 4 pets");
  expect(getRule("pets", "equip")).toMatchObject({ text: "Equip 4 pets" });
  expect(getRule("pets", "equip").valid).toBeUndefined();
  expect(store.plan.problems[0]).toMatchObject({ status: "settled", settled: { at: NOW, answer: "Equip 4 pets" } });
  await expect(api.settle(first.id, "Again")).rejects.toMatchObject({ code: "invalid" });

  const second = await api.openProblem(problem([{ system: "eggs" }]));
  await api.settle(second.id, "Hatch");
  expect(store.plan.systems[1]!.rules.map((r) => r.text)).toEqual(["Rule hatch", "Hatch"]);
});

test("settling with an option applies only that option, and a bad one leaves the problem open", async () => {
  const { id } = await api.openProblem(problem([{ system: "pets" }]));
  store.plan.problems[0]!.options = [
    { label: "Four", result: "", changes: [editEquip("Equip 4 pets")] },
    { label: "Keep it", result: "", changes: [] },
    { label: "Broken", result: "", changes: [{ type: "add_idea", system: "pets", text: "x" }, { type: "add_idea", system: "gone", text: "x" }] },
  ];
  await expect(api.settle(id, 9)).rejects.toMatchObject({ code: "invalid" });
  await expect(api.settle(id, " ")).rejects.toMatchObject({ code: "invalid" });
  await expect(api.settle(id, 2)).rejects.toMatchObject({ code: "not_found" });
  expect(store.plan.problems[0]!.status).toBe("open");
  expect(store.plan.systems[0]!.ideas).toEqual(["one", "two"]);
  await api.settle(id, 1);
  expect(getRule("pets", "equip").text).toBe("Equip 3 pets");
  expect(store.plan.problems[0]!.settled?.answer).toBe("Keep it");
});

test.each([
  ["rewrite it", [{ type: "edit_rule", system: "pets", rule: "merge", text: "Players swap pets for Robux" }]],
  ["bring its words back", [{ type: "add_rule", system: "eggs", id: "swap", text: "Rule merge!" }]],
] as const)("a ready-made answer cannot touch what was put off limits since: %s", async (_what, changes) => {
  const { id } = await api.openProblem(problem([{ system: "pets" }]));
  store.plan.problems[0]!.options = [{ label: "Swap", result: "", changes: changes.map((change) => ({ ...change })) }];
  await api.setStatus({ kind: "rule", system: "pets", rule: "merge" }, "on_hold", "Scams");
  const before = structuredClone(store.plan);
  await expect(api.settle(id, 0)).rejects.toMatchObject({ code: "off_limits", message: expect.stringMatching(/nothing was settled.*Scams.*reopen it first/) });
  await expect(api.settle(id, 0)).rejects.toMatchObject({ message: expect.not.stringMatching(/Leave it|edit_rule/) });
  expect(store.plan).toEqual(before);
});

test("a person can change the game's name and idea", async () => {
  await api.editGame({ pitch: " Hatch pets " });
  expect(store.plan.game).toMatchObject({ name: "Game", pitch: "Hatch pets" });
  await api.editGame({ name: "Pet Game" });
  expect(store.plan.game).toMatchObject({ name: "Pet Game", pitch: "Hatch pets" });
  await expect(api.editGame({ name: " " })).rejects.toMatchObject({ code: "invalid" });
});

test("a rule for the whole game can be edited, removed with a reason and reopened", async () => {
  store.plan.game.rules = ["No ads", "One thumb"];
  await api.editGameRule("No ads", " Never any ads ");
  expect(store.plan.game.rules).toEqual(["Never any ads", "One thumb"]);
  await expect(api.editGameRule("One thumb", "Never any ads")).rejects.toMatchObject({ code: "exists" });
  await expect(api.editGameRule("No ads", "x")).rejects.toMatchObject({ code: "not_found" });

  await expect(api.removeGameRule("One thumb", " ")).rejects.toMatchObject({ code: "invalid" });
  await api.removeGameRule("One thumb", "Tablets matter too");
  expect(store.plan.game).toMatchObject({ rules: ["Never any ads"], removedRules: [{ text: "One thumb", at: NOW, reason: "Tablets matter too" }] });
  await api.reopenGameRule("One thumb");
  expect(store.plan.game.rules).toEqual(["Never any ads", "One thumb"]);
  expect(store.plan.game).not.toHaveProperty("removedRules");
  await expect(api.reopenGameRule("One thumb")).rejects.toMatchObject({ code: "not_found" });
});

test("writing a removed game rule again by hand takes it off the removed ones", async () => {
  store.plan.game.rules = ["One thumb"];
  await api.removeGameRule("One thumb", "Tablets matter too");
  await api.edit([{ type: "add_game_rule", text: "one thumb!" }]);
  expect(store.plan.game).toEqual({ rev: 1, name: "Game", pitch: "", rules: ["one thumb!"] });
});

test("settling as it is changes no rule, also when the problem names none", async () => {
  for (const about of [[{ system: "pets", rule: "equip" }], [{ system: "pets" }], []]) {
    const { id } = await api.openProblem(problem(about));
    const { systems, game } = structuredClone(store.plan);
    await api.settle(id, null);
    expect(store.plan).toMatchObject({ systems, game });
    expect(store.plan.problems.at(-1)).toMatchObject({ status: "settled", settled: { at: NOW, answer: "Fine as it is" } });
  }
});

test("what an answer adds stays signed by whoever wrote the answer", async () => {
  const { id } = await api.openProblem(problem([{ system: "pets" }]));
  Object.assign(store.plan.problems[0]!, { source: "codex", options: [{ label: "Learn", result: "", changes: [{ type: "add_lesson", id: "l", appliesTo: "game", failed: "a", why: "b", instead: "c" }] }] });
  await api.settle(id, 0);
  expect(store.plan.lessons.at(-1)).toMatchObject({ id: "l", by: "codex" });
});

const addSystem = (id: Id) => ({ type: "add_system", id, name: id, summary: "", why: "", when: "ship" }) as const;

test("cards stay where they were shown, however the plan grows", async () => {
  const shown = placeSystems(store.plan);
  store.plan.submissions = [waiting("s1", { changes: [addSystem("boats"), { type: "add_wire", id: "pets-eggs", from: "pets", to: "eggs", effect: "needs", label: "need" }] })];
  await api.approve("s1");
  const { layout } = store.plan;
  expect(Object.keys(layout).sort()).toEqual(["boats", "eggs", "pets"]);
  for (const [id, place] of shown) expect(layout[id]).toEqual(place);
  await api.edit([addSystem("a-first")]);
  await api.move("eggs", 5, 5);
  expect(store.plan.layout).toMatchObject({ ...layout, eggs: { x: 5, y: 5 } });
});

test("a map layout that cannot be saved does not stop the plan", async () => {
  const { update } = store;
  store.update = (mutate) => update((draft) => {
    const before = JSON.stringify(draft.layout), result = mutate(draft);
    if (JSON.stringify(draft.layout) !== before) throw new Error("layout.json was changed outside SuperWire");
    return result;
  });
  await api.edit([addSystem("boats")]);
  expect(store.plan.systems.map((s) => s.id)).toContain("boats");
});

test("finishing notes adds rules and problems and archives every note", async () => {
  store.plan.notes = ["a", "b", "c", "d"].map((id) => ({ id, text: `Note ${id}`, source: "plan.md" }));
  await api.markNote("a", "valid");
  await api.markNote("b", "outdated");
  await api.markNote("d", "contradicts");
  await api.finishNotes();
  expect(store.plan.game.rules).toEqual(["Note a"]);
  expect(store.plan.problems).toMatchObject([{ no: 1, kind: "contradicts", title: "Note d", source: "human", status: "open" }]);
  expect(store.plan.notes).toEqual([]);
  expect(store.archived.map(({ item }) => item)).toMatchObject([{ id: "a", mark: "valid" }, { id: "b", mark: "outdated" }, { id: "c" }, { id: "d", mark: "contradicts" }]);
});

test("a mark on an old note can be taken away again", async () => {
  store.plan.notes = [{ id: "a", text: "Note a", source: "plan.md" }];
  await api.markNote("a", "valid");
  await api.markNote("a", null);
  expect(store.plan.notes).toEqual([{ id: "a", text: "Note a", source: "plan.md" }]);
});

test("a walkthrough can be edited, with the checks a new one gets", async () => {
  const steps = [{ system: "eggs", what: "Hatch" }, { system: "pets", what: "Equip" }];
  await api.edit([{ type: "add_walkthrough", id: "first", name: "First pet", steps }]);
  await api.editWalkthrough("first", { name: "First two pets", steps: [...steps, { system: "eggs", what: "Hatch again" }] });
  expect(store.plan.walkthroughs.find((w) => w.id === "first")).toMatchObject({ name: "First two pets", steps: [{}, {}, { what: "Hatch again" }] });
  const saved = structuredClone(store.plan.walkthroughs);
  await expect(api.editWalkthrough("first", { name: " ", steps })).rejects.toMatchObject({ code: "invalid" });
  await expect(api.editWalkthrough("first", { name: "x", steps: [] })).rejects.toMatchObject({ code: "invalid" });
  await expect(api.editWalkthrough("first", { name: "x", steps: [{ system: "gone", what: "y" }] })).rejects.toMatchObject({ code: "not_found" });
  await expect(api.editWalkthrough("gone", { name: "x", steps })).rejects.toMatchObject({ code: "not_found" });
  expect(store.plan.walkthroughs).toEqual(saved);
});

test("finishing notes still archives them when none is valid", async () => {
  store.plan.notes = [{ id: "a", text: "Note a", source: "plan.md", mark: "done" }];
  await api.finishNotes();
  expect(store.archived).toHaveLength(1);
});

test("small edits: archive, dropIdea and move refuse things that are not there", async () => {
  await api.archive("lessons", "old");
  expect(store.plan.lessons).toEqual([]);
  await expect(api.archive("lessons", "old")).rejects.toMatchObject({ code: "not_found" });
  await api.dropIdea("pets", 0);
  expect(store.plan.systems[0]!.ideas).toEqual(["two"]);
  await expect(api.dropIdea("pets", 1)).rejects.toMatchObject({ code: "not_found" });
  await api.move("pets", 10, -20);
  expect(store.plan.layout["pets"]).toEqual({ x: 10, y: -20 });
  await expect(api.move("gone", 0, 0)).rejects.toMatchObject({ code: "not_found" });
  await expect(api.move("pets", Number.NaN, 0)).rejects.toMatchObject({ code: "invalid" });
});

// ---------- The game document ----------

const docSection = (id: Id) => store.plan.sections.find((s) => s.id === id)!;

test("a document starts from the plan once, with what the game needs first", async () => {
  Object.assign(store.plan.systems[0]!, { when: "later", summary: "Pets  follow you.", why: "They are *fun*." });
  store.plan.systems.push(system("old", [], { status: "removed" }));
  await api.startDocument("plan");
  expect(store.plan.sections.map(({ title, system: about, text }) => [title, about, text])).toEqual([
    ["The idea", undefined, ""], ["EGGS", "eggs", ""], ["PETS", "pets", "Pets follow you.\n\nThey are \\*fun\\*."],
  ]);
  await expect(api.startDocument("blank")).rejects.toMatchObject({ code: "exists" });
  await expect(api.importDocument([{ title: "a", text: "b" }])).rejects.toMatchObject({ code: "exists" });
});

test("sections of an opened file show the rules of the system they are named after", async () => {
  await api.importDocument([{ title: "2. The Pets system", text: "a" }, { title: "Pets", text: "b" }, { title: "Story", text: "c" }]);
  expect(store.plan.sections.map((s) => s.system)).toEqual(["pets", undefined, undefined]);
  expect(new Set(store.plan.sections.map((s) => s.id)).size).toBe(3);
});

test("writing is refused when the words it started from are gone", async () => {
  await api.startDocument("blank");
  const { id } = store.plan.sections[0]!;
  await api.writeSection(id, { text: "" }, { text: "Islands." });
  expect(docSection(id)).toMatchObject({ text: "Islands.", edited: { by: "human", at: NOW } });
  await expect(api.writeSection(id, { text: "" }, { text: "Boats." })).rejects.toMatchObject({ code: "stale_revision" });
  // The title was not touched by anyone else, so only what clashes is refused.
  await api.writeSection(id, { title: "The idea" }, { title: " Our idea " });
  expect(docSection(id)).toMatchObject({ title: "Our idea", text: "Islands." });
  await expect(api.writeSection(id, { title: "Our idea" }, { title: " " })).rejects.toMatchObject({ code: "invalid" });
});

test("a sentence becomes a rule and leaves the text in one step, or nothing happens", async () => {
  await api.startDocument("plan");
  const { id } = store.plan.sections.find((s) => s.system === "eggs")!;
  await api.writeSection(id, { text: "" }, { text: "Eggs wobble. They open." });
  await api.makeRule(id, { text: "Eggs wobble. They open." }, { text: "They open." }, "Eggs wobble", "eggs");
  expect(docSection(id).text).toBe("They open.");
  expect(store.plan.systems[1]!.rules.at(-1)).toMatchObject({ id: "eggs-wobble", text: "Eggs wobble", status: "active", build: "not_made" });
  const before = structuredClone(store.plan);
  await expect(api.makeRule(id, { text: "They open." }, { text: "" }, "eggs WOBBLE!", "eggs")).rejects.toMatchObject({ code: "exists" });
  await expect(api.makeRule(id, { text: "Other words" }, { text: "" }, "They open", "eggs")).rejects.toMatchObject({ code: "stale_revision" });
  expect(store.plan).toEqual(before);
  await api.makeRule(id, {}, {}, "No ads", "game");
  expect(store.plan.game.rules).toEqual(["No ads"]);
  await api.setStatus({ kind: "system", system: "eggs" }, "on_hold", "Later");
  await expect(api.makeRule(id, {}, {}, "They open", "eggs")).rejects.toMatchObject({ code: "off_limits" });
});

test("sections are linked once, moved and archived when they are removed", async () => {
  await api.startDocument("plan");
  const [idea, pets, eggs] = store.plan.sections.map((s) => s.id) as [Id, Id, Id];
  await expect(api.linkSection(idea, "pets")).rejects.toMatchObject({ code: "exists" });
  await api.linkSection(pets, null);
  await api.linkSection(idea, "pets");
  expect(docSection(idea).system).toBe("pets");
  await api.moveSection(eggs, null);
  expect(store.plan.sections.map((s) => s.id)).toEqual([eggs, idea, pets]);
  await api.moveSection(eggs, idea);
  expect(store.plan.sections.map((s) => s.id)).toEqual([idea, eggs, pets]);
  await expect(api.moveSection(eggs, "nowhere")).rejects.toMatchObject({ code: "not_found" });
  await api.removeSection(eggs);
  expect(store.archived).toMatchObject([{ kind: "sections", item: { id: eggs } }]);
});

test("approving an agent's writing is refused when the person changed those words since", async () => {
  await api.startDocument("blank");
  const { id } = store.plan.sections[0]!;
  store.plan.submissions = [waiting("s1", { changes: [{ type: "edit_section", section: id, text: "Theirs." }], replaces: { [`${id}.text`]: "" } })];
  await api.writeSection(id, { text: "" }, { text: "Mine." });
  await expect(api.approve("s1")).rejects.toMatchObject({ code: "stale_revision", message: expect.stringContaining("the writing of \"The idea\"") });
  expect(docSection(id).text).toBe("Mine.");
});
