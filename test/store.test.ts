import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { build } from "esbuild";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "../src/core/store";
import type { DocSection, Lesson, LocalStore, Note, Plan, Submission, System } from "../src/shared/types";
import { readArchive } from "./archive";

/** Set by a test to make a rename fail. */
let failRename: ((to: string) => string | undefined) | undefined;
/** Set by a test to act as if another program holds this plan file open. */
let heldFile: string | undefined;
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    readFile: async (...args: Parameters<typeof real.readFile>) => {
      const name = String(args[0]).replaceAll("\\", "/");
      if (heldFile && name.endsWith(`.superwire/${heldFile}`)) throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${name}'`), { code: "EBUSY" });
      return real.readFile(...args);
    },
    rename: async (from: string, to: string) => {
      const code = failRename?.(to.replaceAll("\\", "/"));
      if (code) throw Object.assign(new Error(`${code}: made to fail`), { code });
      return real.rename(from, to);
    },
  };
});

const AT = "2026-01-02T03:04:05.000Z";
const system = (id: string, more: Partial<System> = {}): System =>
  ({ id, rev: 0, name: id.toUpperCase(), when: "ship", status: "active", summary: "", why: "", rules: [], ideas: [], ...more });
const lesson = (id: string): Lesson => ({ id, rev: 0, appliesTo: "game", failed: "a", why: "b", instead: "c", by: "me", at: AT });
const submission = (id: string): Submission => ({
  id, kind: "change", by: "claude", at: AT, title: id, basedOn: {}, changes: [], replaces: {}, lookAt: [], status: "waiting",
});

let root: string;
let store: LocalStore;
const open: LocalStore[] = [];
const newStore = () => {
  const made = createStore(root);
  open.push(made);
  return made;
};
const path = (...parts: string[]) => join(root, ".superwire", ...parts);
const read = (...parts: string[]) => readFile(path(...parts), "utf8");
const readJson = async (...parts: string[]) => JSON.parse(await read(...parts)) as Record<string, unknown>;
const write = async (file: string, value: unknown) => {
  await mkdir(dirname(path(file)), { recursive: true });
  await writeFile(path(file), typeof value === "string" ? value : JSON.stringify(value));
};
const isThere = (...parts: string[]) => stat(path(...parts)).then(() => true, () => false);
const settle = (ms = 500) => new Promise((done) => setTimeout(done, ms));

/** Everything in .superwire except the version stamp, for comparing before and after. */
async function everything(): Promise<Record<string, string>> {
  const entries = await readdir(path(), { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  const pairs = await Promise.all(files.map(async (file) => [file.slice(path().length + 1).replaceAll("\\", "/"), await readFile(file, "utf8")] as const));
  return Object.fromEntries(pairs.filter(([name]) => !name.startsWith("local/.tmp")).sort());
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "superwire-store-"));
  store = newStore();
});

afterEach(async () => {
  failRename = undefined;
  heldFile = undefined;
  for (const made of open.splice(0)) made.dispose();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("create", () => {
  it("makes a plan whose local folder is ignored by Git", async () => {
    expect(await store.exists()).toBe(false);
    await store.create("  Pet Game ");
    expect(await store.exists()).toBe(true);
    expect((await store.load()).game).toEqual({ rev: 1, name: "Pet Game", pitch: "", rules: [] });
    expect(await read("local", ".gitignore")).toBe("*\n");
    expect(await read("game.json")).toBe('{\n  "rev": 1,\n  "name": "Pet Game",\n  "pitch": "",\n  "rules": []\n}\n');
    expect(await store.outsideEdits()).toEqual([]);
  });

  it("keeps the idea it was given, and forgets a plan whose folder was deleted", async () => {
    await store.create("Old");
    await store.update((draft) => void draft.systems.push(system("pets")));
    await rm(path(), { recursive: true });
    await store.create("New", " Hatch pets ");
    expect(await store.load()).toMatchObject({ game: { rev: 1, name: "New", pitch: "Hatch pets" }, systems: [] });
    expect(await store.outsideEdits()).toEqual([]);
  });

  it("refuses a second plan and a blank name", async () => {
    await expect(store.create("  ")).rejects.toMatchObject({ code: "invalid" });
    await store.create("One");
    await expect(store.create("Two")).rejects.toMatchObject({ code: "exists" });
    expect((await store.load()).game.name).toBe("One");
  });

  it("refuses inside the SuperWire repo, at any depth", async () => {
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "superwire" }));
    const deep = join(root, "examples", "game");
    await mkdir(deep, { recursive: true });
    for (const folder of [root, deep]) {
      const inside = createStore(folder);
      await expect(inside.create("Game")).rejects.toMatchObject({ code: "invalid" });
      expect(await stat(join(folder, ".superwire")).then(() => true, () => false)).toBe(false);
    }
    await expect(createStore(join(import.meta.dirname, "..")).create("Game")).rejects.toMatchObject({ code: "invalid" });
  });

  it("is not put off by another project's package.json", async () => {
    await writeFile(join(root, "package.json"), "{ not json");
    await store.create("Game");
    expect(await store.exists()).toBe(true);
  });
});

describe("without a plan", () => {
  it("says so and writes nothing", async () => {
    await expect(store.load()).rejects.toMatchObject({ code: "no_plan" });
    await expect(store.update(() => 1)).rejects.toMatchObject({ code: "no_plan" });
    await expect(store.writeLocal("claims.json", [])).rejects.toMatchObject({ code: "no_plan" });
    expect(await store.readLocal("claims.json", ["none"])).toEqual(["none"]);
    expect(await isThere()).toBe(false);
  });
});

describe("update", () => {
  beforeEach(() => store.create("Game"));

  it("writes only changed items, each with rev + 1", async () => {
    await store.update((draft) => void draft.systems.push(system("pets"), system("eggs")));
    await writeFile(path("systems", "eggs.json"), JSON.stringify(await readJson("systems", "eggs.json")));
    const eggs = await read("systems", "eggs.json");
    const returned = await store.update((draft) => {
      const pets = draft.systems.find((s) => s.id === "pets")!;
      pets.summary = "Follow you";
      return pets;
    });
    const plan = await store.load();
    expect(plan.systems.map((s) => [s.id, s.rev])).toEqual([["eggs", 1], ["pets", 2]]);
    expect(plan.game.rev).toBe(1);
    expect(returned.rev).toBe(2);
    expect(await read("systems", "eggs.json")).toBe(eggs);
    expect((await readJson("systems", "pets.json")).rev).toBe(2);
  });

  it("does not trust revisions set by the caller", async () => {
    await store.update((draft) => void draft.systems.push(system("pets", { rev: 40 })));
    await store.update((draft) => void (draft.systems[0]!.rev = 90));
    expect((await store.load()).systems[0]!.rev).toBe(1);
  });

  it("writes nothing and stays silent when nothing changed", async () => {
    const before = await everything();
    const heard = vi.fn();
    store.onChange(heard);
    await store.update((draft) => void (draft.layout = { ...draft.layout }));
    expect(await everything()).toEqual(before);
    expect(heard).not.toHaveBeenCalled();
  });

  it("writes nothing when the change throws, is invalid or reuses an id", async () => {
    await store.update((draft) => void draft.systems.push(system("pets")));
    const before = await everything();
    await expect(store.update((draft) => {
      draft.systems[0]!.name = "Changed";
      throw new Error("stop");
    })).rejects.toThrow("stop");
    await expect(store.update((draft) => {
      draft.systems[0]!.name = "Changed";
      draft.layout.pets = { x: Number.NaN, y: 0 };
    })).rejects.toMatchObject({ code: "invalid" });
    await expect(store.update((draft) => void draft.systems.push(system("pets")))).rejects.toMatchObject({ code: "exists" });
    await expect(store.update(async (draft) => void (draft.systems[0]!.name = "Late"))).rejects.toMatchObject({ code: "invalid" });
    expect(await everything()).toEqual(before);
    expect((await store.load()).systems[0]!.name).toBe("PETS");
  });

  it.each(["../../evil", "a/b", "a\\b", "Pets", "nul", ""])("never builds a path from the unsafe id %j", async (id) => {
    const before = await everything();
    await expect(store.update((draft) => void draft.systems.push(system(id)))).rejects.toMatchObject({ code: "invalid" });
    await expect(store.archive("systems", id)).rejects.toMatchObject({ code: "invalid" });
    expect(await everything()).toEqual(before);
    expect(await readdir(root)).toEqual([".superwire"]);
  });

  it("runs one at a time, across stores in one process", async () => {
    const other = newStore();
    await store.update((draft) => void draft.systems.push(system("pets")));
    await Promise.all(Array.from({ length: 20 }, (_, i) =>
      (i % 2 ? store : other).update((draft) => void draft.systems[0]!.ideas.push(`idea ${i}`))));
    const plan = await store.load();
    expect(plan.systems[0]!.ideas).toHaveLength(20);
    expect(plan.systems[0]!.rev).toBe(21);
    expect(await other.load()).toEqual(plan);
  });

  it("keeps working after a failed update", async () => {
    await Promise.allSettled([store.update(() => { throw new Error("no"); }), store.update((draft) => void (draft.game.pitch = "Yes"))]);
    expect((await store.load()).game.pitch).toBe("Yes");
  });

  it("hands out copies, so a caller cannot change the plan by accident", async () => {
    (await store.load()).game.name = "Changed";
    expect((await store.load()).game.name).toBe("Game");
  });
});

describe("all or nothing", () => {
  const change = (draft: Plan) => {
    draft.game.pitch = "New";
    draft.systems[0]!.name = "New";
    draft.systems.push(system("eggs"));
    draft.lessons = [];
  };

  beforeEach(async () => {
    await store.create("Game");
    await store.update((draft) => {
      draft.systems.push(system("pets"));
      draft.lessons.push(lesson("old"));
    });
  });

  it("puts everything back when a write fails partway, wherever that is", async () => {
    const before = await everything();
    let writes = 0;
    failRename = () => void writes++;
    for (let failAt = 1; ; failAt++) {
      writes = 0;
      failRename = () => (++writes === failAt ? "ENOSPC" : undefined);
      const failed = await store.update(change).then(() => false, (error: Error) => {
        expect(error.message).toContain("Nothing was changed");
        return true;
      });
      if (!failed) {
        expect(failAt).toBeGreaterThan(8);
        break;
      }
      expect(await everything()).toEqual(before);
      expect((await store.load()).systems.map((s) => s.name)).toEqual(["PETS"]);
      expect(await store.outsideEdits()).toEqual([]);
    }
    expect((await store.load()).systems.map((s) => [s.name, s.rev])).toEqual([["EGGS", 1], ["New", 2]]);
  });

  it("undoes on the next load when even the undo failed", async () => {
    const before = await everything();
    let writes = 0;
    failRename = () => (++writes > 4 ? "ENOSPC" : undefined);
    await expect(store.update(change)).rejects.toThrow("put back the next time");
    failRename = undefined;
    expect(await isThere("local", ".journal.json")).toBe(true);
    expect((await store.load()).systems.map((s) => s.name)).toEqual(["PETS"]);
    expect(await everything()).toEqual(before);
  });

  it("waits out a short Windows file lock", async () => {
    let refusals = 3;
    failRename = (to) => (to.endsWith("systems/pets.json") && refusals-- > 0 ? "EPERM" : undefined);
    await store.update(change);
    expect(await store.outsideEdits()).toEqual([]);
    expect((await readJson("systems", "pets.json")).name).toBe("New");
  });

  it("ignores a journal that points outside the plan", async () => {
    await writeFile(join(root, "mine.txt"), "x");
    await write("local/.journal.json", [{ path: "../mine.txt", before: "evil", after: "x" }]);
    await store.load();
    expect(await readFile(join(root, "mine.txt"), "utf8")).toBe("x");
  });
});

describe("separate processes", () => {
  let bundle: string;

  beforeEach(async () => {
    bundle = join(root, "store.cjs");
    await build({ entryPoints: [join(import.meta.dirname, "../src/core/store.ts")], bundle: true, platform: "node", format: "cjs", outfile: bundle });
    await store.create("Game");
    await store.update((draft) => {
      draft.systems.push(system("pets"));
      draft.lessons.push(lesson("old"));
    });
  });

  /** Runs a script with `store` ready. Kill the process on the nth file change by passing dieAt. */
  function run(script: string, dieAt = 0): Promise<number | null> {
    const code = `
      const fs = require("node:fs/promises");
      let left = ${dieAt};
      for (const name of ["rename", "unlink"]) {
        const real = fs[name];
        fs[name] = (...args) => {
          if (String(args.at(-1)).endsWith(".lock")) return real(...args);
          if (left && --left === 0) process.exit(9);
          return real(...args);
        };
      }
      const store = require(${JSON.stringify(bundle)}).createStore(${JSON.stringify(root)});
      (async () => { ${script} })().catch((error) => { console.error(error); process.exit(1); });`;
    return new Promise((done) => spawn(process.execPath, ["-e", code], { stdio: ["ignore", "inherit", "inherit"] }).on("exit", done));
  }

  it("a crash at any moment leaves the plan fully before or fully after", { timeout: 60_000 }, async () => {
    const script = `await store.update((draft) => {
      draft.game.pitch += "x";
      draft.systems[0].name += "x";
      draft.systems.push({ ...draft.systems[0], id: "new-" + draft.game.pitch.length, name: "New" });
      draft.layout.pets = { x: draft.game.pitch.length, y: 0 };
    });`;
    let crashes = 0;
    for (let dieAt = 1; ; dieAt++) {
      const before = await store.load();
      const code = await run(script, dieAt);
      if (code === 0) break;
      expect(code).toBe(9);
      crashes++;
      const next = newStore();
      expect(await next.load()).toEqual(before);
      expect(await next.outsideEdits()).toEqual([]);
      expect(await isThere("local", ".journal.json")).toBe(false);
    }
    expect(crashes).toBeGreaterThan(8);
    const after = await store.load();
    expect(after.game.pitch).toBe("x");
    expect(after.systems.map((s) => s.name)).toEqual(["New", "PETSx"]);
    expect(await store.outsideEdits()).toEqual([]);
  });

  it("keeps an edit someone made between the crash and the next load", async () => {
    // Dies on deleting the journal, when every file is already written.
    let dieAt = 1;
    while (true) {
      const code = await run(`await store.update((draft) => { draft.systems[0].name = "New"; draft.game.pitch = "New"; });`, dieAt);
      expect(code).toBe(9);
      if ((await readJson("game.json")).pitch === "New" && (await readJson("local", "accepted", "game.json")).pitch === "New") break;
      await store.load();
      dieAt++;
    }
    await write("systems/pets.json", { ...(await readJson("systems", "pets.json")), name: "By hand" });
    const next = newStore();
    const plan = await next.load();
    expect(plan.systems[0]!.name).toBe("PETS");
    expect(plan.game.pitch).toBe("");
    expect((await next.outsideEdits()).map((edit) => edit.path)).toEqual(["systems/pets.json"]);
    expect((await readJson("systems", "pets.json")).name).toBe("By hand");
  });

  it("two windows writing at once lose nothing", { timeout: 30_000 }, async () => {
    const add = `for (let i = 0; i < 15; i++) await store.update((draft) => { draft.systems[0].ideas.push(process.pid + "-" + i); });`;
    expect(await Promise.all([run(add), run(add)])).toEqual([0, 0]);
    const [pets] = (await store.load()).systems;
    expect(new Set(pets!.ideas).size).toBe(30);
    expect(pets!.rev).toBe(31);
    expect(await store.outsideEdits()).toEqual([]);
  });

  it("two windows that find the same leftover lock lose nothing", { timeout: 60_000 }, async () => {
    const rounds = 40;
    const window = `
      const { existsSync } = require("node:fs");
      const go = ${JSON.stringify(join(root, "go-"))};
      // Ends by itself if the test fails before the last round.
      setTimeout(() => process.exit(3), 40_000).unref();
      for (let i = 0; i < ${rounds}; i++) {
        while (!existsSync(go + i)) await new Promise((done) => setImmediate(done));
        await store.update((draft) => { draft.systems[0].ideas.push(process.pid + "-" + i); });
        await fs.writeFile(go + i + "-" + process.pid, "");
      }`;
    const windows = Promise.all([run(window), run(window)]);
    for (let i = 0; i < rounds; i++) {
      await writeFile(path("local", ".lock"), "999999 dead");
      await writeFile(join(root, `go-${i}`), "");
      while ((await readdir(root)).filter((name) => name.startsWith(`go-${i}-`)).length < 2) await settle(5);
    }
    expect(await windows).toEqual([0, 0]);
    expect(new Set((await store.load()).systems[0]!.ideas).size).toBe(rounds * 2);
    expect((await readdir(path("local"))).filter((name) => name.endsWith(".lock"))).toEqual([]);
  });

  it("another window's write is announced, and is not an outside edit", async () => {
    const heard = vi.fn();
    store.onChange(heard);
    await settle();
    heard.mockClear();
    expect(await run(`await store.update((draft) => { draft.game.pitch = "From next door"; });`)).toBe(0);
    await vi.waitFor(() => expect(heard).toHaveBeenCalled(), 3000);
    expect((await store.load()).game.pitch).toBe("From next door");
    expect(await store.outsideEdits()).toEqual([]);
  });
});

describe("archive", () => {
  beforeEach(() => store.create("Game"));

  it("takes an approved submission along in the same write that approves it", async () => {
    await store.update((draft) => void draft.submissions.push(submission("s1")));
    const approve = () => store.update((draft) => {
      draft.game.pitch = "New";
      Object.assign(draft.submissions[0]!, { status: "approved", decided: { at: AT } });
    });
    failRename = (to) => (to.includes("/archive/") ? "ENOSPC" : undefined);
    await expect(approve()).rejects.toThrow("Nothing was changed");
    expect(await store.load()).toMatchObject({ game: { pitch: "" }, submissions: [{ id: "s1", status: "waiting" }] });
    failRename = undefined;
    await approve();
    expect((await store.load()).submissions).toEqual([]);
    expect(await isThere("submissions", "s1.json")).toBe(false);
    expect(await readArchive(root, "submissions")).toMatchObject([{ id: "s1", status: "approved", decided: { at: AT } }]);
  });

  it("moves an item out of the plan and keeps its last state", async () => {
    await store.update((draft) => void draft.submissions.push(submission("s1"), submission("s2")));
    await store.update((draft) => Object.assign(draft.submissions[0]!, { status: "rejected", decided: { at: AT, reason: "No" } }));
    await store.archive("submissions", "s1");
    expect((await store.load()).submissions.map((s) => s.id)).toEqual(["s2"]);
    expect(await isThere("submissions", "s1.json")).toBe(false);
    expect(await readArchive(root, "submissions")).toMatchObject([{ id: "s1", decided: { reason: "No" } }]);
    expect(await store.outsideEdits()).toEqual([]);
    await expect(store.archive("submissions", "s1")).rejects.toMatchObject({ code: "not_found" });
  });

  it("takes single notes out of notes.json", async () => {
    const note = (id: string): Note => ({ id, text: id, source: "a.md" });
    await store.update((draft) => void draft.notes.push(note("n1"), note("n2")));
    await store.archive("notes", "n1");
    expect((await store.load()).notes.map((n) => n.id)).toEqual(["n2"]);
    expect((await readArchive(root, "notes")).map((n) => n.id)).toEqual(["n1"]);
  });

  it("never overwrites an older archived item with the same id", async () => {
    for (const failed of ["first", "second"]) {
      await store.update((draft) => void draft.lessons.push({ ...lesson("same"), failed }));
      await store.archive("lessons", "same");
    }
    expect((await readArchive(root, "lessons")).map((l) => l.failed).sort()).toEqual(["first", "second"]);
  });

  it("also catches items an update drops, so nothing is deleted for good", async () => {
    await store.update((draft) => void draft.systems.push(system("pets")));
    await store.update((draft) => void (draft.systems = []));
    expect(await isThere("systems", "pets.json")).toBe(false);
    expect(await readArchive(root, "systems")).toMatchObject([{ id: "pets" }]);
  });
});

describe("outside edits", () => {
  beforeEach(async () => {
    await store.create("Game");
    await store.update((draft) => {
      const rule = { id: "equip", text: "Equip 3", status: "active", build: "not_made", files: [], valid: { at: AT } } as const;
      draft.systems.push(system("pets", { rules: [{ ...rule, files: [] }] }), system("eggs"));
    });
  });
  const editPets = async (more: Partial<System>) => write("systems/pets.json", { ...(await readJson("systems", "pets.json")), ...more });
  const edits = async () => (await store.outsideEdits()).map(({ path: file, summary }) => [file, summary]);

  it("do not count until accepted, whatever kind they are", async () => {
    const before = await store.load();
    await editPets({ name: "Dragons", summary: "Fly" });
    await rm(path("systems", "eggs.json"));
    await write("systems/coins.json", system("coins", { rev: 1 }));
    await write("wires/broken.json", '{ "id": "broken", ');
    await write("wires/odd.json", { id: "odd" });
    await write("lessons/one.json", { ...lesson("two"), rev: 1 });
    await write("lessons/Bad Name.json", lesson("x"));
    await write("game.json", "<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> theirs\n");
    expect(await edits()).toEqual([
      ["game.json", "This file still has Git merge conflict markers in it. SuperWire is still using the last good copy."],
      ["lessons/Bad Name.json", expect.stringContaining("file name is not one SuperWire can use")],
      ["lessons/one.json", expect.stringContaining('must be "one"')],
      ["systems/coins.json", 'System "COINS" was added.'],
      ["systems/eggs.json", 'System "EGGS" was deleted.'],
      ["systems/pets.json", 'System "Dragons" was changed: name and summary.'],
      ["wires/broken.json", "This file is not valid JSON. SuperWire is ignoring this file."],
      ["wires/odd.json", expect.stringContaining("does not fit the plan. rev:")],
    ]);
    expect(await store.load()).toEqual(before);
    expect(await newStore().load()).toEqual(before);
  });

  it("ignores line endings and formatting", async () => {
    await writeFile(path("game.json"), `\uFEFF${(await read("game.json")).replaceAll("\n", "\r\n")}`);
    await editPets({});
    expect(await store.outsideEdits()).toEqual([]);
  });

  it("marks only files that cannot be read as broken", async () => {
    await editPets({ name: "Dragons" });
    await write("wires/broken.json", "{");
    expect((await store.outsideEdits()).map((edit) => [edit.path, edit.broken])).toEqual([["systems/pets.json", undefined], ["wires/broken.json", true]]);
  });

  it("drops proof given to the old words of a rule, but keeps proof that came with the edit", async () => {
    const proof = { kind: "test", by: "claude", at: AT } as const;
    await store.update((draft) => { Object.assign(draft.systems.find((s) => s.id === "pets")!.rules[0]!, { build: "proven", proof }); });
    const [rule] = (await store.load()).systems.find((s) => s.id === "pets")!.rules;
    const accepted = async (more: object) => {
      await editPets({ rules: [{ ...rule!, ...more }] });
      await store.acceptOutsideEdit("systems/pets.json");
      return (await store.load()).systems.find((s) => s.id === "pets")!.rules[0]!;
    };
    expect(await accepted({ text: "Equip 5", proof: { ...proof, by: "codex" } })).toMatchObject({ build: "proven", proof: { by: "codex" } });
    const reworded = await accepted({ text: "Equip 6", proof: { ...proof, by: "codex" } });
    expect(reworded.build).toBe("connected");
    expect(reworded.proof).toBeUndefined();
  });

  it("accepts a change, raises its revision and clears Valid on new text", async () => {
    const [pets] = (await store.load()).systems.filter((s) => s.id === "pets");
    await editPets({ rules: [{ ...pets!.rules[0]!, text: "Equip 5" }] });
    await store.acceptOutsideEdit("systems/pets.json");
    const now = (await store.load()).systems.find((s) => s.id === "pets")!;
    expect(now.rules[0]!.text).toBe("Equip 5");
    expect(now.rules[0]!.valid).toBeUndefined();
    expect(now.rev).toBe(2);
    expect(await store.outsideEdits()).toEqual([]);
    expect(await newStore().load()).toEqual(await store.load());
  });

  it("keeps the higher revision that came with a Git pull", async () => {
    await editPets({ name: "Dragons", rev: 7 });
    await store.acceptOutsideEdit("systems/pets.json");
    expect((await store.load()).systems.find((s) => s.id === "pets")).toMatchObject({ name: "Dragons", rev: 7 });
  });

  it("accepts an added and a deleted file", async () => {
    await write("systems/coins.json", system("coins"));
    await rm(path("systems", "eggs.json"));
    await store.acceptOutsideEdit("systems/coins.json");
    await store.acceptOutsideEdit("systems/eggs.json");
    expect((await store.load()).systems.map((s) => [s.id, s.rev])).toEqual([["coins", 1], ["pets", 1]]);
    expect(await store.outsideEdits()).toEqual([]);
  });

  it("reverts changed, deleted, added and corrupt files", async () => {
    const before = await everything();
    await editPets({ name: "Dragons" });
    await rm(path("systems", "eggs.json"));
    await write("systems/coins.json", system("coins"));
    await write("game.json", "oops");
    for (const [file] of await edits()) await store.revertOutsideEdit(file!);
    expect(await store.outsideEdits()).toEqual([]);
    expect(await everything()).toEqual(before);
  });

  it("refuses to accept a corrupt file or lose game.json", async () => {
    await write("systems/pets.json", "oops");
    await rm(path("game.json"));
    await expect(store.acceptOutsideEdit("systems/pets.json")).rejects.toMatchObject({ code: "corrupt" });
    await expect(store.acceptOutsideEdit("game.json")).rejects.toMatchObject({ code: "invalid" });
    expect(await store.exists()).toBe(true);
    await store.revertOutsideEdit("game.json");
    expect((await readJson("game.json")).name).toBe("Game");
  });

  it("refuses paths that are not outside edits", async () => {
    await writeFile(join(root, "mine.json"), "{}");
    for (const file of ["../mine.json", "systems/../../mine.json", "systems/pets.json", "local/claims.json"]) {
      await expect(store.acceptOutsideEdit(file)).rejects.toMatchObject({ code: "not_found" });
      await expect(store.revertOutsideEdit(file)).rejects.toMatchObject({ code: "not_found" });
    }
    expect(await readFile(join(root, "mine.json"), "utf8")).toBe("{}");
  });

  it("still wait for a person after the local folder, or only its version, was deleted", async () => {
    await editPets({ name: "Dragons" });
    for (const gone of [["local"], ["local", "accepted"], ["local", "accepted", ".version"]]) {
      await rm(path(...gone), { recursive: true });
      expect((await store.load()).systems.map((s) => s.name)).toEqual(["EGGS", "PETS"]);
      expect((await edits()).map(([file]) => file)).toEqual(["systems/pets.json"]);
    }
    expect(await read("local", ".gitignore")).toBe("*\n");
    // A window opened later has nothing in memory, but the copies themselves are still there.
    await rm(path("local", "accepted", ".version"));
    const next = newStore();
    expect((await next.load()).systems.map((s) => s.name)).toEqual(["EGGS", "PETS"]);
    expect((await next.outsideEdits()).map((edit) => edit.path)).toEqual(["systems/pets.json"]);
  });

  it("say so when they change what only a person may decide", async () => {
    const off = { status: "removed", statusNote: { at: AT, reason: "Scams" } } as const;
    const swap = { id: "swap", text: "Players swap pets", build: "not_made", files: [], ...off } as const;
    await store.update((draft) => { draft.systems.find((s) => s.id === "pets")!.rules.push({ ...swap, files: [] }); });
    const [equip] = (await store.load()).systems.find((s) => s.id === "pets")!.rules;
    const summary = async (rules: unknown[]) => {
      await write("systems/pets.json", { ...(await readJson("local", "accepted", "systems", "pets.json")), rules });
      return (await edits())[0]?.[1];
    };
    const { statusNote: _, ...reopened } = { ...swap, status: "active" };
    const proof = { kind: "human", by: "human", at: AT };
    expect(await summary([{ ...equip!, text: "Equip 3." }, swap])).toBe('System "PETS" was changed: rules.');
    expect(await summary([{ ...equip!, text: "Equip 3.", build: "proven", proof }, reopened])).toBe(
      'System "PETS" was changed: rules. The rule "Equip 3." now counts as approved by a person. The rule "Players swap pets" was removed on purpose ("Scams") and is now back in the plan.',
    );
    expect(await summary([equip])).toContain('"Players swap pets" was removed on purpose ("Scams"), and this deletes that decision.');
    expect(await summary([{ ...equip!, valid: { at: "2026-02-02T00:00:00.000Z" } }, swap])).toContain("now counts as marked valid by a person.");
    // Proof that Accept would drop, because it was given to the old words, is not announced.
    await store.revertOutsideEdit("systems/pets.json");
    await store.update((draft) => { Object.assign(draft.systems.find((s) => s.id === "pets")!.rules[0]!, { build: "proven", proof }); });
    expect(await summary([{ ...equip!, text: "Equip 4", build: "proven", proof }, swap])).toBe('System "PETS" was changed: rules.');
    await write("systems/coins.json", system("coins", { rev: 1, rules: [{ ...equip!, build: "proven", proof } as never] }));
    expect((await edits())[0]).toEqual(["systems/coins.json", 'System "COINS" was added. The rule "Equip 3" now counts as approved by a person and marked valid by a person.']);
  });

  it("spells out when a hand edit brings back a rule removed for the whole game", async () => {
    const gone = { text: "One thumb", at: AT, reason: "Tablets" };
    await store.update((draft) => { draft.game.removedRules = [gone]; });
    const { removedRules: _, ...game } = (await store.load()).game;
    await write("game.json", { ...game, rules: ["One thumb"] });
    expect((await edits())[0]?.[1]).toContain('The rule "One thumb" was removed on purpose ("Tablets") and is now back in the plan.');
    await write("game.json", game);
    expect((await edits())[0]?.[1]).toContain('The rule "One thumb" was removed on purpose ("Tablets"), and this deletes that decision.');
  });

  it("does not stop the rest of the plan when another program holds one file", async () => {
    await editPets({ name: "Dragons" });
    await write("systems/eggs.json", system("eggs", { rev: 1, name: "Changed" }));
    heldFile = "systems/pets.json";
    const found = await store.outsideEdits();
    expect(found.map((edit) => [edit.path, edit.broken])).toEqual([["systems/eggs.json", undefined], ["systems/pets.json", true]]);
    expect(found[1]!.summary).toContain('System "PETS" is in use by another program');
    for (const doing of [
      () => store.acceptOutsideEdit("systems/pets.json"), () => store.revertOutsideEdit("systems/pets.json"),
      () => store.update((draft) => void (draft.systems.find((s) => s.id === "pets")!.summary = "x")),
    ]) {
      await expect(doing()).rejects.toMatchObject({ name: "SuperWireError", message: expect.not.stringMatching(/EBUSY|[A-Z]:\\/) });
    }
    await store.acceptOutsideEdit("systems/eggs.json");
    heldFile = undefined;
    expect((await edits()).map(([file]) => file)).toEqual(["systems/pets.json"]);
  }, 30_000);

  it("are never overwritten by an update, but do not block other items", async () => {
    await editPets({ name: "Dragons" });
    const change = (id: string) => store.update((draft) => void (draft.systems.find((s) => s.id === id)!.summary = "x"));
    await expect(change("pets")).rejects.toThrow("changed outside SuperWire");
    await expect(store.archive("systems", "pets")).rejects.toThrow("changed outside SuperWire");
    await change("eggs");
    expect((await readJson("systems", "pets.json")).name).toBe("Dragons");
  });
});

describe("a fresh clone", () => {
  beforeEach(async () => {
    await write("game.json", { rev: 4, name: "Cloned", pitch: "", rules: [] });
    await write("systems/pets.json", system("pets", { rev: 3 }));
  });

  it("accepts what Git delivered and sets up the ignored folder", async () => {
    const plan = await store.load();
    expect(plan.game.name).toBe("Cloned");
    expect(plan.systems.map((s) => [s.id, s.rev])).toEqual([["pets", 3]]);
    expect(await store.outsideEdits()).toEqual([]);
    expect(await read("local", ".gitignore")).toBe("*\n");
  });

  it("puts the .gitignore back before writing anything local", async () => {
    await store.writeLocal("connection.json", { port: 1, token: "secret" });
    expect(await read("local", ".gitignore")).toBe("*\n");
  });

  it("loads around a corrupt file, even game.json", async () => {
    await write("systems/eggs.json", "oops");
    await write("game.json", "oops");
    expect((await store.load()).systems.map((s) => s.id)).toEqual(["pets"]);
    expect((await store.outsideEdits()).map((edit) => edit.path)).toEqual(["game.json", "systems/eggs.json"]);
    await expect(store.update((draft) => void (draft.game.pitch = "x"))).rejects.toThrow("changed outside SuperWire");
    await expect(store.revertOutsideEdit("game.json")).rejects.toMatchObject({ code: "invalid" });
    await write("game.json", { rev: 4, name: "Fixed", pitch: "", rules: [] });
    await store.acceptOutsideEdit("game.json");
    expect((await store.load()).game).toMatchObject({ name: "Fixed", rev: 4 });
  });

  it("starts the first load over when it was interrupted", async () => {
    await write("local/accepted/game.json", { rev: 1, name: "Half done", pitch: "", rules: [] });
    await write("local/accepted/.version", "first load");
    expect((await store.load()).game.name).toBe("Cloned");
  });

  it("waits for the rest of a plan that Git is still writing", async () => {
    await rm(path(), { recursive: true });
    await write("game.json", { rev: 4, name: "Cloned", pitch: "", rules: [] });
    const loading = store.load();
    for (const id of ["coins", "eggs", "pets"]) {
      await settle(150);
      await write(`systems/${id}.json`, system(id, { rev: 1 }));
    }
    expect((await loading).systems.map((s) => s.id)).toEqual(["coins", "eggs", "pets"]);
    expect(await store.outsideEdits()).toEqual([]);
  });

  it("offers the plan file again when the accepted copy is damaged", async () => {
    await store.load();
    await write("local/accepted/systems/pets.json", "\0\0\0");
    const next = newStore();
    expect((await next.load()).systems).toEqual([]);
    expect((await next.outsideEdits()).map((edit) => edit.path)).toEqual(["systems/pets.json"]);
  });
});

describe("local files", () => {
  beforeEach(() => store.create("Game"));

  it("round-trip, and fall back when missing or damaged", async () => {
    await store.writeLocal("claims.json", [1]);
    expect(await store.readLocal("claims.json", [])).toEqual([1]);
    expect(await store.readLocal("claims", [])).toEqual([1]);
    expect(await store.readLocal("stamps", "none")).toBe("none");
    await write("local/claims.json", "[1");
    expect(await store.readLocal("claims.json", [])).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("are closed to other accounts, because the token is among them", async () => {
    await chmod(path("local"), 0o755);
    await store.writeLocal("connection.json", { port: 1, token: "secret" });
    expect((await stat(path("local"))).mode & 0o077).toBe(0);
    expect((await stat(path())).mode & 0o050).toBe(0o050);
  });

  it("updateLocal loses nothing when two stores change a file at once", async () => {
    const other = newStore();
    await Promise.all(Array.from({ length: 20 }, (_, i) =>
      (i % 2 ? store : other).updateLocal<number[]>("list.json", [], (list, plan) => [...list, plan.game.rev * i])));
    expect((await store.readLocal<number[]>("list.json", [])).sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i));
  });

  it("refuses names that leave the folder", async () => {
    for (const name of ["../game", "accepted/game", ".journal", ".gitignore"]) {
      await expect(store.writeLocal(name, {})).rejects.toMatchObject({ code: "invalid" });
      await expect(store.readLocal(name, {})).rejects.toMatchObject({ code: "invalid" });
    }
  });
});

describe("onChange", () => {
  it("fires once for each of SuperWire's own writes", async () => {
    const heard = vi.fn();
    store.onChange(heard);
    await store.create("Game");
    await store.update((draft) => void draft.systems.push(system("pets")));
    await store.archive("systems", "pets");
    await store.writeLocal("claims.json", [1]);
    await store.writeLocal("claims.json", [1]);
    await settle(700);
    expect(heard).toHaveBeenCalledTimes(4);
  });

  it("fires for changed, corrupt and restored files, and once for an accept", async () => {
    await store.create("Game");
    const heard = vi.fn();
    store.onChange(heard);
    await settle();
    expect(heard).not.toHaveBeenCalled();
    const expectNews = async (doing: () => Promise<unknown>) => {
      heard.mockClear();
      await doing();
      await vi.waitFor(() => expect(heard).toHaveBeenCalled(), 3000);
      await settle(300);
    };
    const original = await read("game.json");
    await expectNews(() => write("game.json", "oops"));
    await expectNews(() => writeFile(path("game.json"), original));
    await expectNews(() => write("systems/pets.json", system("pets")));
    await expectNews(() => store.acceptOutsideEdit("systems/pets.json"));
    expect(heard).toHaveBeenCalledTimes(1);
    await expectNews(() => rm(path("systems", "pets.json")));
    await expectNews(() => store.revertOutsideEdit("systems/pets.json"));
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("hears editors that save by renaming, and the folder leaving and coming back", async () => {
    await store.create("Game");
    const heard = vi.fn();
    store.onChange(heard);
    await settle();
    await write("game.json.swap", { rev: 1, name: "Renamed", pitch: "", rules: [] });
    await rename(path("game.json.swap"), path("game.json"));
    await vi.waitFor(() => expect(heard).toHaveBeenCalled(), 3000);
    await settle(300);
    heard.mockClear();
    await rm(path(), { recursive: true, force: true, maxRetries: 10 });
    await vi.waitFor(() => expect(heard).toHaveBeenCalled(), 3000);
    await expect(store.load()).rejects.toMatchObject({ code: "no_plan" });
    await store.create("Again");
    await settle();
    heard.mockClear();
    await write("systems/pets.json", system("pets"));
    await vi.waitFor(() => expect(heard).toHaveBeenCalled(), 3000);
  });

  it("stops after unsubscribing, and one failing listener does not affect the rest", async () => {
    await store.create("Game");
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const heard = vi.fn();
    const gone = vi.fn();
    store.onChange(() => { throw new Error("broken listener"); });
    store.onChange(heard);
    store.onChange(gone)();
    await store.update((draft) => void (draft.game.pitch = "x"));
    expect(heard).toHaveBeenCalledTimes(1);
    expect(gone).not.toHaveBeenCalled();
    quiet.mockRestore();
  });
});

describe("the game document", () => {
  const section = (id: string, order: number): DocSection => ({ id, rev: 0, title: id, order, text: "Words", edited: { by: "human", at: AT } });

  it("keeps each section in its own file, in the person's order, and archives the ones taken out", async () => {
    await store.create("Game", "");
    await store.update((plan) => { plan.sections.push(section("a-last", 3), section("z-first", 1), section("m-between", 1.5)); });
    expect((await newStore().load()).sections.map((s) => s.id)).toEqual(["z-first", "m-between", "a-last"]);
    expect(await readJson("sections", "z-first.json")).toMatchObject({ rev: 1, text: "Words" });
    await store.update((plan) => { plan.sections.find((s) => s.id === "a-last")!.text = "Other"; });
    expect((await store.load()).sections.map((s) => s.rev)).toEqual([1, 1, 2]);
    await store.archive("sections", "a-last");
    expect(await isThere("sections", "a-last.json")).toBe(false);
    expect(await readArchive(root, "sections")).toHaveLength(1);
  });

  it("holds back a section edited by hand until the person accepts it", async () => {
    await store.create("Game", "");
    await store.update((plan) => { plan.sections.push(section("idea", 1)); });
    await write("sections/idea.json", { ...section("idea", 1), rev: 1, text: "By hand" });
    expect((await store.load()).sections[0]!.text).toBe("Words");
    expect(await store.outsideEdits()).toMatchObject([{ path: "sections/idea.json" }]);
    await store.acceptOutsideEdit("sections/idea.json");
    expect((await store.load()).sections[0]!.text).toBe("By hand");
  });
});
