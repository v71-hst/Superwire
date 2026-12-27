import { beforeEach, describe, expect, it } from "vitest";
import { readReplaced } from "../src/core/changes";
import { createHumanApi } from "../src/core/humanApi";
import { createLinkedFiles, type LinkedFiles } from "../src/core/linkedFiles";
import { SuperWireError } from "../src/shared/types";
import type { FileStamp, LocalStore, Plan, Rule, Submission, Wire } from "../src/shared/types";

/** In-memory store: only the parts linkedFiles uses do anything. */
function fakeStore(plan: Plan, local: Record<string, unknown> = {}) {
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((listener) => listener());
  const counts = { updates: 0, localWrites: 0 };
  let refuse = false;
  const unused = async () => { throw new Error("not used by linkedFiles"); };
  const store: LocalStore = {
    root: "/game",
    exists: async () => true,
    create: unused,
    load: async () => structuredClone(plan),
    async update(mutate) {
      if (refuse) throw new Error("refused");
      counts.updates++;
      const draft = structuredClone(plan);
      const result = mutate(draft);
      draft.submissions = draft.submissions.filter((s) => s.status !== "approved");
      plan = draft;
      changed();
      return result;
    },
    async archive(kind, id) {
      if (kind === "submissions") plan.submissions = plan.submissions.filter((s) => s.id !== id);
      changed();
    },
    readLocal: async <T>(name: string, fallback: T) => (name in local ? JSON.parse(local[name] as string) as T : fallback),
    updateLocal: async <T>(name: string, fallback: T, change: (value: T, plan: Plan) => T) =>
      store.writeLocal(name, change(await store.readLocal(name, fallback), await store.load())),
    async writeLocal(name, value) {
      counts.localWrites++;
      local[name] = JSON.stringify(value);
      changed();
    },
    outsideEdits: async () => [],
    acceptOutsideEdit: unused,
    revertOutsideEdit: unused,
    onChange(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    dispose() {},
  };
  return { store, local, counts, refuseUpdates(value: boolean) { refuse = value; } };
}

const rule = (id: string, extra: Partial<Rule> = {}): Rule =>
  ({ id, text: id, status: "active", build: "not_made", files: [], ...extra });

const wire: Wire = {
  id: "eggs-pets", rev: 1, from: "eggs", to: "pets", effect: "turns_into", label: "hatch into",
  status: "active", build: "not_made", files: [],
};

function makePlan(rules: Rule[]): Plan {
  return {
    game: { rev: 1, name: "Game", pitch: "", rules: [] },
    systems: [
      { id: "pets", rev: 1, name: "Pets", when: "ship", status: "active", summary: "", why: "", rules, ideas: [] },
      { id: "eggs", rev: 1, name: "Eggs", when: "ship", status: "active", summary: "", why: "", rules: [], ideas: [] },
    ],
    wires: [structuredClone(wire)], lessons: [], problems: [], walkthroughs: [], sections: [], submissions: [], notes: [], layout: {},
  };
}

const A = "src/a.luau";
const B = "src/b.luau";
const TESTED_AT = "2026-01-01T09:59:00.000Z";
const studioProof = (at: string): Partial<Rule> => ({ build: "proven", proof: { kind: "studio", by: "person", at } });

let disk: Map<string, FileStamp>;
let clock: number;
let fake: ReturnType<typeof fakeStore>;
let linked: LinkedFiles;

const now = () => new Date(clock);
const tick = () => { clock += 60_000; };
const edit = (file: string) => { tick(); disk.set(file, { mtimeMs: clock, size: 10 }); };
const stat = async (file: string) => disk.get(file) ?? null;

function start(rules: Rule[], local?: Record<string, unknown>) {
  fake = fakeStore(makePlan(rules), local);
  linked = createLinkedFiles(fake.store, stat, now);
}

/** Closes and opens the project again on the same computer. */
const restart = () => { linked = createLinkedFiles(fake.store, stat, now); };

async function getRule(id = "equip"): Promise<Rule> {
  const found = (await fake.store.load()).systems[0]?.rules.find((r) => r.id === id);
  if (!found) throw new Error(`no rule ${id}`);
  return found;
}

type Target = { system: string; rule: string } | { wire: string };
const EQUIP: Target = { system: "pets", rule: "equip" };

/** As agentApi sends it: with the text of every rule it is about. */
async function save(sent: Submission) {
  await fake.store.update((draft) => { draft.submissions.push({ ...sent, replaces: readReplaced(draft, sent.changes) }); });
}

function submission(id: string, files: string[], targets: Target[]): Submission {
  return {
    id, kind: "report", by: "Claude", at: now().toISOString(), title: id, basedOn: {}, replaces: {}, lookAt: [], status: "waiting",
    changes: targets.map((target) => ({ type: "report_build", target, build: "connected", files, testPassed: { at: TESTED_AT } })),
  };
}

async function report(id: string, files: string[], targets: Target[] = [EQUIP]) {
  tick();
  await linked.stamp(id, files);
  await save(submission(id, files, targets));
  await linked.check();
}

/** The real approve and reject, because the stamps only carry over if both sides agree on how. */
const human = () => createHumanApi({ store: fake.store, now });
async function approve(id: string) { tick(); await human().approve(id); }
async function reject(id: string) { tick(); await human().reject(id, "not like this"); }

beforeEach(() => {
  clock = Date.parse("2026-01-01T10:00:00.000Z");
  disk = new Map([[A, { mtimeMs: 1.5, size: 5 }], [B, { mtimeMs: 2.25, size: 6 }]]);
  start([rule("equip"), rule("merge")]);
});

describe("after a report is approved", () => {
  it("keeps the proof while the files stay the same", async () => {
    await report("r1", [A, B]);
    await approve("r1");
    await linked.check();
    restart();
    await linked.check();
    expect(await getRule()).toMatchObject({ build: "proven", proof: { kind: "test" } });
  });

  it("drops proof when a file changes, and says which file and when", async () => {
    await report("r1", [A, B]);
    await approve("r1");
    await linked.check();
    edit(B);
    await linked.check();
    const dropped = await getRule();
    expect(dropped).toMatchObject({ build: "connected", stale: { file: B, at: now().toISOString() } });
    expect(dropped.proof).toBeUndefined();
  });

  it("counts an edit made while the report waited, even across a restart", async () => {
    await report("r1", [A]);
    edit(A);
    restart();
    await linked.check();
    await approve("r1");
    await linked.check();
    expect(await getRule()).toMatchObject({ build: "connected", stale: { file: A } });
  });

  it("works when the submission is saved before its files are stamped", async () => {
    await save(submission("r1", [A], [EQUIP]));
    await linked.stamp("r1", [A]);
    edit(A);
    await approve("r1");
    await linked.check();
    expect((await getRule()).stale?.file).toBe(A);
  });

  it("counts a deleted file as a change", async () => {
    await report("r1", [A]);
    await approve("r1");
    await linked.check();
    disk.delete(A);
    await linked.check();
    expect((await getRule()).stale?.file).toBe(A);
  });

  it("notices a change of size alone and a modified time that went backwards", async () => {
    for (const stamp of [{ mtimeMs: 1.5, size: 9 }, { mtimeMs: 1, size: 5 }]) {
      disk.set(A, { mtimeMs: 1.5, size: 5 });
      start([rule("equip")]);
      await report("r1", [A]);
      await approve("r1");
      disk.set(A, stamp);
      await linked.check();
      expect((await getRule()).build).toBe("connected");
    }
  });

  it("covers wires and every item in the same report, and leaves other items alone", async () => {
    await report("r1", [A], [EQUIP, { wire: "eggs-pets" }]);
    await report("r2", [B], [{ system: "pets", rule: "merge" }]);
    await approve("r1");
    await approve("r2");
    edit(A);
    await linked.check();
    expect((await getRule()).build).toBe("connected");
    expect((await fake.store.load()).wires[0]).toMatchObject({ build: "connected", stale: { file: A } });
    expect((await getRule("merge")).build).toBe("proven");
  });
});

describe("which stamps a proof gets", () => {
  it("uses the new report's stamps when an item is proven again", async () => {
    await report("r1", [A]);
    await approve("r1");
    await linked.check();
    edit(A);
    await linked.check();
    await report("r2", [A]);
    await approve("r2");
    await linked.check();
    expect((await getRule()).build).toBe("proven");
    edit(A);
    await linked.check();
    expect((await getRule()).build).toBe("connected");
  });

  it("ignores a report that is still waiting", async () => {
    await report("r1", [A]);
    edit(A);
    await report("r2", [A]);
    await approve("r1");
    await linked.check();
    expect((await getRule()).build).toBe("connected");
    await approve("r2");
    await linked.check();
    expect((await getRule()).build).toBe("proven");
  });

  it("ignores a rejected report", async () => {
    await report("r1", [A]);
    edit(A);
    await report("r2", [A]);
    await reject("r2");
    // No check in between: both are decided by the time stamps are matched.
    await approve("r1");
    await linked.check();
    expect((await getRule()).build).toBe("connected");
  });

  it("holds a person's confirm to the files as they are then, not to an older report", async () => {
    await report("r1", [A]);
    edit(A);
    await approve("r1");
    await human().confirm({ kind: "rule", system: "pets", rule: "equip" }, "studio");
    await linked.check();
    expect((await getRule()).build).toBe("proven");
    edit(A);
    await linked.check();
    expect((await getRule()).build).toBe("connected");
  });
});

describe("on another computer", () => {
  it("records missing stamps and leaves the proof alone, then notices later changes", async () => {
    start([rule("equip", { ...studioProof(TESTED_AT), files: [A] })]);
    await linked.check();
    expect((await getRule()).build).toBe("proven");
    edit(A);
    await linked.check();
    expect((await getRule()).build).toBe("connected");
  });

  it("does not call it a change when a file arrives after the plan", async () => {
    disk.delete(A);
    start([rule("equip", { ...studioProof(TESTED_AT), files: [A] })]);
    await linked.check();
    edit(A);
    await linked.check();
    expect((await getRule()).build).toBe("proven");
    disk.delete(A);
    await linked.check();
    expect((await getRule()).build).toBe("connected");
  });
});

describe("check", () => {
  it("settles when it runs on every store change", async () => {
    const running: Promise<void>[] = [];
    fake.store.onChange(() => { running.push(linked.check()); });
    await report("r1", [A]);
    edit(A);
    await approve("r1");
    for (const check of running) await check;
    expect(running.length).toBeLessThan(25);
    expect((await getRule()).build).toBe("connected");
    const before = { ...fake.counts };
    await linked.check();
    expect(fake.counts).toEqual(before);
  });

  it("drops proof in every system it can, even when one plan file cannot be changed", async () => {
    start([rule("equip", { ...studioProof(TESTED_AT), files: [A] })]);
    await fake.store.update((draft) => {
      draft.systems[1]!.rules.push(rule("hatch", { ...studioProof(TESTED_AT), files: [B] }));
      Object.assign(draft.wires[0]!, { ...studioProof(TESTED_AT), files: [A] });
    });
    await linked.check();
    edit(A);
    edit(B);
    const update = fake.store.update;
    // As the real store does while pets.json waits for a person.
    fake.store.update = async (mutate) => {
      const draft = await fake.store.load();
      mutate(draft);
      if (draft.systems[0]!.rules[0]!.build !== "proven") throw new SuperWireError("stale_revision", "pets.json was changed outside SuperWire");
      return update(mutate);
    };
    await expect(linked.check()).rejects.toThrow("pets.json");
    const plan = await fake.store.load();
    expect(plan.systems[1]!.rules[0]).toMatchObject({ build: "connected", stale: { file: B } });
    expect(plan.wires[0]).toMatchObject({ build: "connected", stale: { file: A } });
    fake.store.update = update;
    await linked.check();
    expect((await getRule()).stale?.file).toBe(A);
  });

  it("keeps the stamps of a report that arrives in another window while files are being looked at", async () => {
    start([rule("equip"), rule("merge", { ...studioProof(TESTED_AT), files: [B] })]);
    const serving = createLinkedFiles(fake.store, stat, now);
    let arrived = false;
    linked = createLinkedFiles(fake.store, async (file) => {
      const found = await stat(file);
      if (!arrived) {
        arrived = true;
        await serving.stamp("r2", [A]);
        await save(submission("r2", [A], [EQUIP]));
        await serving.check();
      }
      return found;
    }, now);
    await linked.check();
    expect(arrived).toBe(true);
    edit(A);
    await approve("r2");
    await linked.check();
    expect((await getRule()).stale?.file).toBe(A);
  });

  it("starts over when stamps.json holds something else", async () => {
    start([rule("equip", { ...studioProof(TESTED_AT), files: [A] })], { "stamps.json": "{}" });
    await linked.check();
    edit(A);
    await linked.check();
    expect((await getRule()).build).toBe("connected");
  });

  it("refuses to stamp a file that is not there", async () => {
    await expect(linked.stamp("r1", [A, "src/typo.luau"])).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/"src\/typo.luau" is not a file/) });
    expect(fake.local["stamps.json"]).toBeUndefined();
  });

  it("still finds the change after an update was refused", async () => {
    await report("r1", [A]);
    edit(A);
    await approve("r1");
    fake.refuseUpdates(true);
    await expect(linked.check()).rejects.toThrow("refused");
    fake.refuseUpdates(false);
    await linked.check();
    expect((await getRule()).stale?.file).toBe(A);
  });

  it("does not drop a proof given while the files were being looked at", async () => {
    start([rule("equip", { ...studioProof(TESTED_AT), files: [A] })]);
    await linked.check();
    edit(A);
    let confirmed = false;
    linked = createLinkedFiles(fake.store, async (file) => {
      if (!confirmed) {
        confirmed = true;
        await human().confirm({ kind: "rule", system: "pets", rule: "equip" }, "studio");
      }
      return stat(file);
    }, now);
    await linked.check();
    await linked.check();
    expect((await getRule()).build).toBe("proven");
  });

  it("keeps every stamp when reports arrive together", async () => {
    await Promise.all([linked.stamp("r1", [A]), linked.stamp("r2", [B]), linked.check()]);
    expect(Object.keys(JSON.parse(fake.local["stamps.json"] as string).waiting)).toEqual(["r1", "r2"]);
  });

  it("forgets stamps of decided reports and of reports that were never saved", async () => {
    await linked.stamp("never-saved", [A]);
    await report("r1", [A]);
    await reject("r1");
    await linked.check();
    const waiting = () => Object.keys(JSON.parse(fake.local["stamps.json"] as string).waiting);
    expect(waiting()).toEqual(["never-saved"]);
    clock += 25 * 60 * 60 * 1000;
    await linked.check();
    expect(waiting()).toEqual([]);
  });

  it("handles file names that match built-in object properties", async () => {
    for (const file of ["constructor", "__proto__"]) disk.set(file, { mtimeMs: 1, size: 1 });
    await report("r1", ["constructor", "__proto__"]);
    await approve("r1");
    await linked.check();
    expect((await getRule()).build).toBe("proven");
    edit("__proto__");
    await linked.check();
    expect((await getRule()).stale?.file).toBe("__proto__");
  });
});

it("watches each file behind a current proof once, and nothing else", async () => {
  start([
    rule("equip", { ...studioProof(TESTED_AT), files: [B, A] }),
    rule("merge", { ...studioProof(TESTED_AT), files: [A] }),
    rule("trade", { build: "connected", files: ["src/c.luau"] }),
  ]);
  expect(await linked.watched()).toEqual([A, B]);
});
