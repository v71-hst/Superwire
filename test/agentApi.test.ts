import { beforeEach, describe, expect, it } from "vitest";
import { createAgentApi } from "../src/core/agentApi";
import { createClaims, type Claims } from "../src/core/claims";
import type { LinkedFiles } from "../src/core/linkedFiles";
import { submissionSchema } from "../src/core/schema";
import { systemIcons } from "../src/shared/systemIcons";
import { icons } from "../src/webview/icons";
import type { AgentApi, Change, Plan, Rule, Store, System, Wire } from "../src/shared/types";

const claude = { name: "claude", session: "a" };
const claudeToo = { name: "claude", session: "b" };

const made = { status: "active", build: "not_made", files: [] as string[] } as const;
const note = { at: "2026-01-02T00:00:00.000Z", reason: "Too slow to play" };
const rule = (id: string, text: string, extra: Partial<Rule> = {}): Rule => ({ id, text, ...made, ...extra });
const system = (id: string, rev: number, name: string, rules: Rule[], extra: Partial<System> = {}): System => ({
  id, rev, name, when: "ship", status: "active", summary: "", why: "", rules, ideas: [], ...extra,
});
const wire = (id: string, from: string, to: string): Wire => ({ id, rev: 2, from, to, effect: "gives", label: "gives", ...made });

function startPlan(): Plan {
  return {
    game: { rev: 1, name: "Game", pitch: "", rules: [] },
    systems: [
      system("pets", 4, "Pets", [rule("equip", "Equip 3 pets"), rule("trade", "Pets can be traded", { status: "removed", statusNote: note })]),
      system("gold", 7, "Gold", [rule("cap", "Gold stops at 1000")]),
      system("eggs", 1, "Eggs", []),
      system("raids", 1, "Raids", [], { status: "on_hold", statusNote: note }),
    ],
    wires: [wire("gold-pets", "gold", "pets"), wire("gold-eggs", "gold", "eggs")],
    lessons: [], problems: [], walkthroughs: [], sections: [], submissions: [],
    notes: [{ id: "n1", text: "Pets level up", source: "a.md" }, { id: "n2", text: "Old", source: "a.md", mark: "outdated" }],
    layout: {},
  };
}

/** Clones on the way in and out and throws away a failed draft, like the real store. */
function memoryStore() {
  let plan = startPlan();
  const local = new Map<string, unknown>();
  const hooks: { beforeUpdate?: (plan: Plan) => void } = {};
  const store = {
    load: async () => structuredClone(plan),
    async update<T>(mutate: (draft: Plan) => T): Promise<T> {
      hooks.beforeUpdate?.(plan);
      const draft = structuredClone(plan);
      const result = mutate(draft);
      plan = draft;
      return result;
    },
    async archive(_kind: string, id: string) {
      plan = { ...plan, submissions: plan.submissions.filter((s) => s.id !== id) };
    },
    readLocal: async <T>(name: string, fallback: T) => structuredClone((local.get(name) as T | undefined) ?? fallback),
    writeLocal: async (name: string, value: unknown) => { local.set(name, structuredClone(value)); },
  } as unknown as Store;
  return { store, hooks, plan: () => plan };
}

let time: number;
let memory: ReturnType<typeof memoryStore>;
let claims: Claims;
let stamped: { submission: string; files: string[]; savedAlready: boolean }[];
let stampFails: Error | undefined;
let api: AgentApi;

beforeEach(() => {
  time = Date.parse("2026-03-01T12:00:00.000Z");
  const now = () => new Date(time);
  memory = memoryStore();
  stamped = [];
  stampFails = undefined;
  const linked: LinkedFiles = {
    async stamp(submission, files) { if (stampFails) throw stampFails; stamped.push({ submission, files, savedAlready: memory.plan().submissions.length > 0 }); },
    check: async () => undefined,
    watched: async () => [],
  };
  claims = createClaims(memory.store, now);
  api = createAgentApi({ store: memory.store, claims, linked, now });
});

const editEquip: Change = { type: "edit_rule", system: "pets", rule: "equip", text: "Equip 4 pets" };
const proposal = (changes: Change[], basedOn: Record<string, number> = { pets: 4 }) => ({ title: "Four pets", basedOn, changes });
const built = (files: string[], target: { system: string; rule: string } | { wire: string } = { system: "pets", rule: "equip" }): Change =>
  ({ type: "report_build", target, build: "connected", files, testPassed: { at: "2026-03-01T11:59:00.000Z" } });
const report = (changes: Change[], basedOn: Record<string, number> = { pets: 4 }) => ({ ...proposal(changes, basedOn), lookAt: ["  the pet screen ", " "] });

const refused = (code: string, message: RegExp = /./) => ({ code, message: expect.stringMatching(message) });

describe("propose", () => {
  it("saves a waiting submission and leaves the plan alone", async () => {
    const before = memory.plan();
    const saved = await api.propose(claude, proposal([editEquip]));
    expect(saved).toMatchObject({
      kind: "change", by: "claude", status: "waiting", at: "2026-03-01T12:00:00.000Z",
      basedOn: { pets: 4 }, replaces: { "pets/equip.text": "Equip 3 pets" },
    });
    expect(submissionSchema.safeParse(saved).success).toBe(true);
    expect(memory.plan()).toEqual({ ...before, submissions: [saved] });
  });

  it("refuses old, missing and unread revisions and names the current ones", async () => {
    await expect(api.propose(claude, proposal([editEquip], { pets: 3 }))).rejects.toMatchObject(refused("stale_revision", /"pets" is at revision 4, you read 3/));
    await expect(api.propose(claude, proposal([editEquip], {}))).rejects.toMatchObject(refused("stale_revision", /revision 4/));
    await expect(api.propose(claude, proposal([editEquip], { pets: 4, gold: 6 }))).rejects.toMatchObject(refused("stale_revision", /"gold" is at revision 7/));
    await expect(api.propose(claude, proposal([{ type: "add_game_rule", text: "No ads" }], {}))).rejects.toMatchObject(refused("stale_revision", /"game" is at revision 1.*Read it again with get_overview,/));
    await expect(api.propose(claude, proposal([{ type: "edit_wire", wire: "gold-eggs", label: "buys" }], {}))).rejects.toMatchObject(refused("stale_revision", /Read it again with open_system {"system":"gold"},/));
    expect(memory.plan().submissions).toEqual([]);
  });

  it("needs no revision for new items, and drops ids that are not in the plan", async () => {
    const saved = await api.propose(claude, proposal([
      { type: "add_system", id: "constructor", name: "Builder", summary: "", why: "", when: "later" },
      { type: "add_rule", system: "constructor", id: "one", text: "Builds one thing" },
    ], { constructor: 0 }));
    expect(saved.basedOn).toEqual({});
  });

  it("refuses when the plan changes between the check and the save", async () => {
    memory.hooks.beforeUpdate = (plan) => { plan.systems[0]!.rev = 5; };
    await expect(api.propose(claude, proposal([editEquip]))).rejects.toMatchObject(refused("stale_revision", /revision 5/));
    expect(memory.plan().submissions).toEqual([]);
  });

  it("refuses what is off limits, also under a new id", async () => {
    await expect(api.propose(claude, proposal([{ type: "edit_rule", system: "pets", rule: "trade", text: "x" }]))).rejects.toMatchObject(refused("off_limits", /2026-01-02.*Too slow/));
    await expect(api.propose(claude, proposal([{ type: "add_rule", system: "pets", id: "swap", text: "pets can be TRADED!" }]))).rejects.toMatchObject(refused("off_limits"));
    await expect(api.propose(claude, proposal([{ type: "add_system", id: "raids-2", name: "raids", summary: "", why: "", when: "ship" }]))).rejects.toMatchObject(refused("off_limits"));
  });

  it("says what to do about something that is not in the plan, or not yet", async () => {
    const edit = (rule: string): Change => ({ type: "edit_rule", system: "pets", rule, text: "x" });
    await expect(api.propose(claude, proposal([edit("refund")]))).rejects.toMatchObject(refused("not_found", /open_system with "pets"/));
    await api.propose(claude, { ...proposal([{ type: "add_rule", system: "pets", id: "refund", text: "Pets can be returned" }]), title: "Refunds" });
    await expect(api.propose(claude, proposal([edit("refund")]))).rejects.toMatchObject(refused("not_found", /"Refunds", which still waits for a person/));
    await api.claim(claude, "pets", "take");
    await expect(api.report(claude, "pets", report([built(["a.lua"], { system: "pets", rule: "refund" })]))).rejects.toMatchObject(refused("not_found", /"Refunds"/));
    await expect(api.propose(claude, proposal([{ type: "add_wire", id: "w", from: "pets", to: "nope", effect: "gives", label: "x" }]))).rejects.toMatchObject(refused("not_found", /get_overview/));
  });

  it("refuses an icon the map cannot draw, and lists the ones it can", async () => {
    const shop = (icon: string): Change => ({ type: "add_system", id: "shop", name: "Shop", summary: "", why: "", when: "ship", icon });
    await expect(api.propose(claude, proposal([shop("tractor")], {}))).rejects.toMatchObject(refused("invalid", /"tractor".*shopping-bag/));
    await expect(api.propose(claude, proposal([shop("store")], {}))).resolves.toBeDefined();
    expect(systemIcons.filter((name) => !Object.hasOwn(icons, name))).toEqual([]);
  });

  it("cannot be used to report work without a claim", async () => {
    await expect(api.propose(claude, proposal([built(["src/pets.lua"])]))).rejects.toMatchObject(refused("invalid", /submit_report/));
  });

  it("refuses changes with fields that agents may not set", async () => {
    const sneaky = { ...editEquip, valid: { at: "2026-03-01T11:59:00.000Z" } } as Change;
    await expect(api.propose(claude, proposal([sneaky]))).rejects.toMatchObject(refused("invalid", /valid/));
    await expect(api.propose(claude, proposal([]))).rejects.toMatchObject(refused("invalid"));
    await expect(api.propose(claude, { ...proposal([editEquip]), title: " " })).rejects.toMatchObject(refused("invalid", /title/));
  });

  it("renews only the sender's own claim on the system", async () => {
    await api.claim(claude, "pets", "take");
    await api.claim(claudeToo, "gold", "take");
    time += 10 * 60_000;
    await api.propose(claude, proposal([editEquip, { type: "add_idea", system: "gold", text: "Gold rain" }], { pets: 4, gold: 7 }));
    expect((await api.claims()).map((c) => [c.system, c.until])).toEqual([["gold", "2026-03-01T12:30:00.000Z"], ["pets", "2026-03-01T12:40:00.000Z"]]);
  });

  it("gives every submission its own id, also after an older one was archived", async () => {
    const ids = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const { id } = await api.propose(claude, { ...proposal([editEquip]), title: "Ünïcode & a very long title ".repeat(8) });
      expect(id).toMatch(/^unicode-a-very-long[a-z0-9-]{0,44}$/);
      ids.add(id);
      await memory.store.archive("submissions", id);
    }
    expect(ids.size).toBe(20);
  });
});

describe("report", () => {
  it("needs a live claim by the same session", async () => {
    await expect(api.report(claude, "pets", report([built([])]))).rejects.toMatchObject(refused("not_claimed"));
    await api.claim(claude, "pets", "take");
    await expect(api.report(claudeToo, "pets", report([built([])]))).rejects.toMatchObject(refused("claimed_by_other"));
    time += 31 * 60_000;
    await expect(api.report(claude, "pets", report([built([])]))).rejects.toMatchObject(refused("not_claimed"));
    expect(memory.plan().submissions).toEqual([]);
  });

  it("saves the report, stamps its files first and renews the claim", async () => {
    await api.claim(claude, "pets", "take");
    time += 10 * 60_000;
    const saved = await api.report(claude, "pets", report([built(["src\\pets.lua", "./src/pets.lua", "src/a/../egg.lua"]), { type: "set_handoff", system: "pets", text: "Done" }]));
    expect(saved).toMatchObject({ kind: "report", lookAt: ["the pet screen"], changes: [{ files: ["src/pets.lua", "src/egg.lua"] }, {}] });
    expect(stamped).toEqual([{ submission: saved.id, files: ["src/pets.lua", "src/egg.lua"], savedAlready: false }]);
    expect((await api.claims())[0]?.until).toBe("2026-03-01T12:40:00.000Z");
    expect(memory.plan().systems).toEqual(startPlan().systems);
  });

  it("needs files behind a passed test, and stops when one of them is not there", async () => {
    await api.claim(claude, "pets", "take");
    await expect(api.report(claude, "pets", report([built([])]))).rejects.toMatchObject(refused("invalid", /needs the files/));
    const untested: Change = { type: "report_build", target: { system: "pets", rule: "equip" }, build: "connected", files: [] };
    await expect(api.report(claude, "pets", report([untested]))).resolves.toBeDefined();
    const before = memory.plan().submissions.length;
    stampFails = new Error("not a file");
    await expect(api.report(claude, "pets", report([built(["src/typo.lua"])]))).rejects.toThrow("not a file");
    expect(memory.plan().submissions).toHaveLength(before);
    // The files of something that was taken out are gone, which is fine.
    await expect(api.report(claude, "pets", report([{ ...untested, build: "not_made", files: ["src/gone.lua"] }]))).resolves.toBeDefined();
  });

  it.each(["../other/x.lua", "src/../../x.lua", "..\\x.lua", "/etc/passwd", "C:\\x.lua", "C:x.lua", "\\\\pc\\share\\x.lua", ".. /x.lua", "", ".", "a\0b"])(
    "refuses the path %j before looking at any file", async (path) => {
      await api.claim(claude, "pets", "take");
      await expect(api.report(claude, "pets", report([built([path])]))).rejects.toMatchObject(refused("invalid", /inside the workspace/));
      expect(stamped).toEqual([]);
      expect(memory.plan().submissions).toEqual([]);
    });

  it("covers the claimed system and its wires, and nothing else", async () => {
    await api.claim(claude, "pets", "take");
    const all = { pets: 4, gold: 7, "gold-pets": 2, "gold-eggs": 2 };
    await api.report(claude, "pets", report([built(["src/a.lua"], { wire: "gold-pets" })], all));
    await api.report(claude, "pets", report([
      { type: "add_wire", id: "pets-eggs", from: "pets", to: "eggs", effect: "gives", label: "lay" },
      built(["src/a.lua"], { wire: "pets-eggs" }),
    ], all));
    const outside: Change[] = [built(["src/a.lua"], { wire: "gold-eggs" }), built(["src/a.lua"], { system: "gold", rule: "cap" }), { type: "set_handoff", system: "gold", text: "x" }];
    for (const change of outside) {
      await expect(api.report(claude, "pets", report([change], all))).rejects.toMatchObject(refused("not_claimed"));
    }
  });

  it("refuses a system put on hold after it was claimed, whatever the report says", async () => {
    await api.claim(claude, "pets", "take");
    await memory.store.update((draft) => { Object.assign(draft.systems[0]!, { status: "on_hold", statusNote: note }); });
    const lesson: Change = { type: "add_lesson", id: "l", appliesTo: "game", failed: "a", why: "b", instead: "c" };
    await expect(api.report(claude, "pets", report([lesson]))).rejects.toMatchObject(refused("off_limits", /Too slow/));
  });
});

describe("suggestNotes", () => {
  it("adds suggestions without deciding anything", async () => {
    await api.suggestNotes(claude, [{ id: "n1", mark: "valid", reason: "Still true", about: { system: "pets", rule: "equip" } }]);
    expect(memory.plan().notes[0]).toEqual({
      id: "n1", text: "Pets level up", source: "a.md",
      suggested: { mark: "valid", reason: "Still true", about: { system: "pets", rule: "equip" }, by: "claude" },
    });
  });

  it("keeps none of a batch when one is refused", async () => {
    const good = { id: "n1", mark: "valid", reason: "Still true" } as const;
    await expect(api.suggestNotes(claude, [good, { ...good, id: "nope" }])).rejects.toMatchObject(refused("not_found"));
    await expect(api.suggestNotes(claude, [good, { ...good, id: "n2" }])).rejects.toMatchObject(refused("human_only"));
    await expect(api.suggestNotes(claude, [good, { ...good, about: { system: "nope" } }])).rejects.toMatchObject(refused("not_found"));
    await expect(api.suggestNotes(claude, [{ ...good, reason: " " }])).rejects.toMatchObject(refused("invalid"));
    expect(memory.plan().notes).toEqual(startPlan().notes);
  });
});

describe("the agent API as a boundary", () => {
  it("has nothing only a person may do", () => {
    expect(Object.keys(api).sort()).toEqual(["claim", "claims", "plan", "propose", "report", "suggestNotes"]);
  });

  it("does not let an agent pass as a person or as SuperWire's checks", async () => {
    for (const name of ["human", "Human ", "check", ""]) {
      await expect(api.propose({ name, session: "a" }, proposal([editEquip]))).rejects.toMatchObject(refused("invalid"));
    }
  });

  it("releases a claim and answers with null", async () => {
    await api.claim(claude, "pets", "take");
    expect(await api.claim(claude, "pets", "release")).toBeNull();
    expect(await api.claims()).toEqual([]);
  });
});

describe("the game document", () => {
  it("needs the revision of a section it edits, and says where to read it", async () => {
    await memory.store.update((draft) => {
      draft.sections = [{ id: "pets-text", rev: 5, title: "Pets", order: 1, system: "pets", text: "Old.", edited: { by: "human", at: note.at } }];
    });
    const edit: Change = { type: "edit_section", section: "pets-text", text: "New." };
    await expect(api.propose(claude, proposal([edit], {}))).rejects.toMatchObject({ message: expect.stringContaining("read_document") });
    await expect(api.propose(claude, proposal([edit], { "pets-text": 4 }))).rejects.toMatchObject(refused("stale_revision", /5/));
    expect(await api.propose(claude, proposal([edit], { "pets-text": 5 }))).toMatchObject({ status: "waiting", replaces: { "pets-text.text": "Old." } });
    // It waits: only a person changes the document.
    expect(memory.plan().sections[0]!.text).toBe("Old.");
  });
});
