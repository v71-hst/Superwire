// Reads and writes .superwire. local/accepted/ holds the plan as SuperWire last wrote or accepted it, and is what
// load() returns. The files beside it are what people share through Git; when the two differ, that is an outside edit.

import { createHash, randomUUID } from "node:crypto";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { chmod, mkdir, open, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  type DocSection, type Game, type Id, type Layout, type Note, type OutsideEdit, type LocalStore, type Plan, type PlanFile, type Status,
  type System, type Trackable, SuperWireError,
} from "../shared/types";
import { dropTrust } from "./changes";
import {
  gameSchema, idSchema, layoutSchema, lessonSchema, noteSchema, problemSchema, sectionSchema, submissionSchema, systemSchema,
  walkthroughSchema, wireSchema,
} from "./schema";

const FOLDER = ".superwire";
const ACCEPTED = "local/accepted/";
/** Changes with every write, so another window can tell that the plan it holds in memory is old. */
const VERSION = `${ACCEPTED}.version`;
/** Stands in VERSION while the first load is still copying, so a crash in between starts it over. */
const FIRST_LOAD = "first load";
// Names starting with a dot can never clash with a readLocal/writeLocal name.
const JOURNAL = "local/.journal.json";
const LOCK = "local/.lock";
const TEMP = `local/.tmp-${process.pid}`;

/** How long another SuperWire window may hold the lock before it is treated as stuck. */
const LOCK_WAIT_MS = 15_000;
const LOCK_POLL_MS = 25;
const WATCH_SETTLE_MS = 100;
/** Stands in for a version after listeners were told that the plan cannot be read, so its return is news again. */
const UNREADABLE = "unreadable";
const FILES_AT_ONCE = 32;
/** Plan files this fresh may be the start of a Git checkout, so the first load waits until nothing more arrives. */
const FRESH_MS = 2_000;
const ARRIVAL_POLL_MS = 300;
const ARRIVAL_POLLS = 30;

const folders = {
  systems: { schema: systemSchema, noun: "System", title: "name" },
  wires: { schema: wireSchema, noun: "Connection", title: "label" },
  lessons: { schema: lessonSchema, noun: "Lesson", title: "failed" },
  problems: { schema: problemSchema, noun: "Problem", title: "title" },
  walkthroughs: { schema: walkthroughSchema, noun: "Walkthrough", title: "name" },
  sections: { schema: sectionSchema, noun: "Section", title: "title" },
  submissions: { schema: submissionSchema, noun: "Submission", title: "title" },
} satisfies Partial<Record<PlanFile, { schema: z.ZodType; noun: string; title: string }>>;
type Folder = keyof typeof folders;
const folderNames = Object.keys(folders) as Folder[];

const singles: Record<string, { schema: z.ZodType; noun: string }> = {
  "game.json": { schema: gameSchema, noun: "The game's own details" },
  "notes.json": { schema: z.array(noteSchema), noun: "The old notes" },
  "layout.json": { schema: layoutSchema, noun: "The map positions" },
};

type ArchiveKind = Exclude<PlanFile, "game" | "layout">;
type Item = { id: Id; rev?: number };
/** Plan files by their path inside .superwire, such as "systems/pets.json". */
type Files = Map<string, unknown>;
/** What to write at each path inside .superwire. null deletes the file. */
type Writes = Map<string, string | null>;
interface Snapshot { version: string; files: Files; plan: Plan }

type Edit = OutsideEdit & { text: string | null } & (
  | { kind: "invalid" }
  /** Another program holds the file, so nobody can tell whether it changed. */
  | { kind: "held" }
  | { kind: "deleted" }
  | { kind: "added" | "changed"; value: unknown }
);

const undoSchema = z.array(z.strictObject({ path: z.string(), before: z.string().nullable(), after: z.string().nullable() }));
type UndoStep = z.infer<typeof undoSchema>[number];

/** One queue per folder, shared by every store in this process. */
const queues = new Map<string, Promise<unknown>>();

export function createStore(root: string): LocalStore {
  const base = resolve(root);
  const at = (path: string) => join(base, FOLDER, path);
  const queueKey = process.platform === "win32" ? base.toLowerCase() : base;

  let snapshot: Snapshot | null = null;
  let watcher: FSWatcher | null = null;
  let settleTimer: NodeJS.Timeout | undefined;
  let disposed = false;
  const listeners = new Set<() => void>();
  /** What listeners were last told about, so SuperWire's own writes are not announced a second time by the watcher. */
  let toldVersion: string | null = null;
  let toldEdits = new Map<string, string | null>();

  // ---------- Queue and lock ----------

  function enqueue<T>(job: () => Promise<T>): Promise<T> {
    const result = (queues.get(queueKey) ?? Promise.resolve()).then(job);
    const settled = result.catch(() => undefined);
    queues.set(queueKey, settled);
    void settled.then(() => {
      if (queues.get(queueKey) === settled) queues.delete(queueKey);
    });
    return result;
  }

  async function withLock<T>(job: () => Promise<T>): Promise<T> {
    await prepareLocal(base);
    const release = await takeLock(at(LOCK));
    try {
      return await job();
    } finally {
      await release();
    }
  }

  /** Runs a job alone, on the newest plan. */
  function alone<T>(job: (now: Snapshot) => Promise<T>): Promise<T> {
    return enqueue(async () => {
      await requirePlan();
      return withLock(async () => job(await refresh()));
    });
  }

  // ---------- Reading ----------

  const exists = async () => (await isFile(at("game.json"))) || (await isFile(at(`${ACCEPTED}game.json`)));

  async function requirePlan(): Promise<void> {
    if (!(await exists())) throw new SuperWireError("no_plan", "There is no game plan in this folder yet. Create one in the SuperWire panel first.");
  }

  async function current(): Promise<Snapshot> {
    await requirePlan();
    // No journal and the same version means nothing was written since, so the lock and the files can be skipped.
    if (snapshot && !(await isFile(at(JOURNAL))) && (await readText(at(VERSION))) === snapshot.version) return snapshot;
    return withLock(refresh);
  }

  /** Only call this while holding the lock. */
  async function refresh(): Promise<Snapshot> {
    await undoUnfinishedWrite();
    const version = await readText(at(VERSION));
    if (version !== null && version === snapshot?.version) return snapshot;
    if (version !== null && version !== FIRST_LOAD) snapshot = snapshotOf(version, await readAccepted());
    // The accepted copy is gone, such as after "git clean -xfd". What a person accepted is still known here.
    else if (snapshot) await writeAccepted(snapshot);
    else snapshot = (version === null ? await adoptAccepted() : null) ?? await acceptEverything();
    toldVersion ??= snapshot.version;
    return snapshot;
  }

  async function writeAccepted({ version, files }: Snapshot): Promise<void> {
    await retry(() => rm(at(ACCEPTED), { recursive: true, force: true }));
    for (const folder of folderNames) await mkdir(at(ACCEPTED + folder), { recursive: true });
    await eachOf([...files], ([path, value]) => retry(() => writeFile(at(ACCEPTED + path), toJson(value))));
    await writeWhole(at(VERSION), version);
  }

  /** Copies without a version were accepted once, since a first load that was cut short says so in the version. */
  async function adoptAccepted(): Promise<Snapshot | null> {
    const files = await readAccepted();
    if (files.size === 0) return null;
    const version = randomUUID();
    await writeWhole(at(VERSION), version);
    return snapshotOf(version, files);
  }

  async function readAccepted(): Promise<Files> {
    const files: Files = new Map();
    const paths = [...Object.keys(singles), ...(await listFolders(at(ACCEPTED)))];
    await eachOf(paths, async (path) => {
      const text = await readText(at(ACCEPTED + path));
      const read = text === null ? null : readPlanFile(path, text);
      // A damaged copy is left out, so its plan file shows up as an outside edit instead of stopping the plan from loading.
      if (read?.ok) files.set(path, read.value);
    });
    return files;
  }

  /** First load on this computer: Git delivered these files, so they are the plan. */
  async function acceptEverything(): Promise<Snapshot> {
    await waitForArrivals();
    await retry(() => rm(at(ACCEPTED), { recursive: true, force: true }));
    await writeWhole(at(VERSION), FIRST_LOAD);
    const files: Files = new Map();
    const paths = [...Object.keys(singles), ...(await listFolders(at("")))];
    for (const folder of folderNames) await mkdir(at(ACCEPTED + folder), { recursive: true });
    await eachOf(paths, async (path) => {
      const text = await readText(at(path));
      const read = text === null ? null : readPlanFile(path, text);
      if (!read?.ok) return;
      files.set(path, read.value);
      await retry(() => writeFile(at(ACCEPTED + path), toJson(read.value)));
    });
    const version = randomUUID();
    await writeWhole(at(VERSION), version);
    return snapshotOf(version, files);
  }

  /** Git writes a plan file by file, game.json first. Returns once two looks in a row find the same files. */
  async function waitForArrivals(): Promise<void> {
    const look = async () => {
      const paths = [...Object.keys(singles), ...(await listFolders(at("")))].sort();
      const seen = await Promise.all(paths.map((path) => stat(at(path)).catch(() => null)));
      return { text: paths.map((path, i) => `${path} ${seen[i]?.mtimeMs} ${seen[i]?.size}`).join("\n"), newest: Math.max(...seen.map((found) => found?.mtimeMs ?? 0)) };
    };
    let last = await look();
    if (last.newest < Date.now() - FRESH_MS) return;
    for (let polls = 0; polls < ARRIVAL_POLLS; polls++) {
      await pause(ARRIVAL_POLL_MS);
      const next = await look();
      if (next.text === last.text) return;
      last = next;
    }
  }

  function snapshotOf(version: string, files: Files): Snapshot {
    const list = <T>(folder: Folder) =>
      [...files.keys()].filter((path) => path.startsWith(`${folder}/`)).sort().map((path) => files.get(path) as T);
    const plan: Plan = {
      game: (files.get("game.json") as Game | undefined) ?? { rev: 0, name: basename(base), pitch: "", rules: [] },
      systems: list("systems"),
      wires: list("wires"),
      lessons: list("lessons"),
      problems: list("problems"),
      walkthroughs: list("walkthroughs"),
      sections: list<DocSection>("sections").sort((a, b) => a.order - b.order),
      submissions: list("submissions"),
      notes: (files.get("notes.json") as Note[] | undefined) ?? [],
      layout: (files.get("layout.json") as Layout | undefined) ?? {},
    };
    return { version, files, plan };
  }

  // ---------- Outside edits ----------

  async function findEdits(files: Files): Promise<Edit[]> {
    const paths = new Set([...Object.keys(singles), ...files.keys(), ...(await listFolders(at("")))]);
    const edits: Edit[] = [];
    await eachOf([...paths], async (path) => {
      const edit = await findEdit(files, path);
      if (edit) edits.push(edit);
    });
    return edits.sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  async function findEdit(files: Files, path: string): Promise<Edit | null> {
    const known = files.get(path);
    let text: string | null;
    try {
      text = await readText(at(path));
    } catch (error) {
      if (!isHeld(error)) throw error;
      const name = known === undefined ? path : nameOf(path, known);
      const summary = `${name} is in use by another program, so SuperWire cannot see if it changed. Close that program, or wait a moment.`;
      return { path, text: summary, kind: "held", at: await changedAt(at(path)), summary };
    }
    if (text === null) {
      if (known === undefined) return null;
      return { path, text, kind: "deleted", at: await changedAt(dirname(at(path))), summary: [`${nameOf(path, known)} was deleted.`, ...trustNews(path, known, undefined)].join(" ") };
    }
    const read = readPlanFile(path, text);
    // Compared as data, because Git may change line endings and an editor may reformat the file.
    if (read.ok && isDeepStrictEqual(read.value, known)) return null;
    const when = await changedAt(at(path));
    if (!read.ok) {
      const meanwhile = known === undefined ? "SuperWire is ignoring this file." : "SuperWire is still using the last good copy.";
      return { path, text, kind: "invalid", at: when, summary: `${read.why} ${meanwhile}` };
    }
    const { value } = read;
    // Described as it would be accepted, so the summary never promises more or less than Accept does.
    const news = trustNews(path, known, acceptedValue(path, known, value));
    if (known === undefined) return { path, text, value, kind: "added", at: when, summary: [`${nameOf(path, value)} was added.`, ...news].join(" ") };
    return { path, text, value, kind: "changed", at: when, summary: [`${nameOf(path, value)} was changed: ${changedParts(path, known, value)}.`, ...news].join(" ") };
  }

  /** The path must match one SuperWire found itself, so a made-up path never reaches the disk. */
  async function requireEdit(files: Files, path: string): Promise<Edit> {
    const edit = (await findEdits(files)).find((found) => found.path === path);
    if (!edit) throw new SuperWireError("not_found", "That file has no outside edit any more. It matches the plan.");
    return edit;
  }

  async function refuseIfEditedOutside(files: Files, paths: Iterable<string>): Promise<void> {
    for (const path of paths) {
      const edit = await findEdit(files, path);
      if (!edit) continue;
      if (edit.kind === "held") throw new SuperWireError("stale_revision", `Nothing was saved. ${edit.summary} Then try again.`);
      throw new SuperWireError(
        "stale_revision",
        `${edit.path} was changed outside SuperWire, so nothing was saved. Accept or undo that edit in the panel first. ${edit.summary}`,
      );
    }
  }

  // ---------- Writing ----------

  /** Saves plan files with their accepted copies, all or none, and tells listeners. */
  async function save(now: Snapshot, changed: Files, removed: Iterable<string>, extra: Writes = new Map()): Promise<void> {
    const files = new Map(now.files);
    const writes: Writes = new Map(extra);
    for (const [path, value] of changed) {
      files.set(path, value);
      writes.set(path, toJson(value)).set(ACCEPTED + path, toJson(value));
    }
    for (const path of removed) {
      files.delete(path);
      writes.set(path, null).set(ACCEPTED + path, null);
    }
    const version = randomUUID();
    writes.set(VERSION, version);
    await writeAll(writes);
    snapshot = snapshotOf(version, files);
    toldVersion = version;
    for (const path of [...changed.keys(), ...removed]) toldEdits.delete(path);
  }

  /**
   * The journal holds what every file said before. While it exists the write has not happened: a failure here, or the
   * next load after a crash, puts the old files back. Deleting it is the moment the write counts.
   */
  async function writeAll(writes: Writes): Promise<void> {
    const steps: UndoStep[] = [];
    try {
      for (const [path, after] of writes) steps.push({ path, before: await readText(at(path)), after });
      await writeWhole(at(JOURNAL), toJson(steps));
      for (const { path, after } of steps) await put(path, after);
      await remove(at(JOURNAL));
    } catch (cause) {
      const undone = await undoUnfinishedWrite().then(() => true, () => false);
      const outcome = undone ? "Nothing was changed." : "The old files will be put back the next time the plan is opened.";
      const reason = cause instanceof Error ? cause.message : String(cause);
      throw new Error(`SuperWire could not save the plan. ${outcome} Check that no other program is holding files in .superwire, then try again. (${reason})`, { cause });
    }
  }

  async function undoUnfinishedWrite(): Promise<void> {
    const text = await readText(at(JOURNAL));
    if (text === null) return;
    const steps = undoSchema.safeParse(parseJson(text));
    // The journal could have arrived through Git, so its paths are checked like any other input.
    if (steps.success && steps.data.every((step) => isOwnPath(step.path))) {
      for (const { path, before, after } of steps.data) {
        const now = await readText(at(path));
        // Someone may have edited a shared file since the crash. That is an outside edit, not ours to overwrite.
        if (now === after || path.startsWith(ACCEPTED)) await put(path, before);
      }
    }
    await remove(at(JOURNAL));
  }

  async function put(path: string, text: string | null): Promise<void> {
    if (text === null) return remove(at(path));
    await writeWhole(at(path), text);
  }

  /** Writes to a temporary file and renames it, so no reader ever sees half a file. */
  async function writeWhole(target: string, text: string): Promise<void> {
    await mkdir(dirname(target), { recursive: true });
    await retry(async () => {
      const file = await open(at(TEMP), "w");
      try {
        await file.writeFile(text);
        await file.sync();
      } finally {
        await file.close();
      }
    });
    await retry(() => rename(at(TEMP), target));
  }

  /** Items leave the plan by moving to archive/. An older archived item with the same id is kept beside it. */
  async function archiveWrites(items: { kind: ArchiveKind; item: Item }[]): Promise<Writes> {
    const writes: Writes = new Map();
    for (const { kind, item } of items) {
      let path = `archive/${kind}/${item.id}.json`;
      for (let n = 2; await isFile(at(path)); n++) path = `archive/${kind}/${item.id.slice(0, 56)}-${n}.json`;
      writes.set(path, toJson(item));
    }
    return writes;
  }

  // ---------- Telling listeners ----------

  function tell(): void {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        console.error("SuperWire: a change listener failed", error);
      }
    }
  }

  function startWatching(): void {
    if (watcher || disposed || listeners.size === 0 || !existsSync(at(""))) return;
    const started = watch(at(""), { recursive: true, persistent: false }, (_event, name) => {
      // Deleting the folder makes Windows repeat one event without end until the watcher is closed. The next call that
      // finds a plan starts a new watcher.
      if (!existsSync(at(""))) {
        stopWatching();
        return checkSoon();
      }
      const path = name?.replaceAll("\\", "/");
      if (path?.startsWith("local") && path !== VERSION) return;
      checkSoon();
    });
    started.on("error", () => {
      stopWatching();
      checkSoon();
    });
    watcher = started;
    checkSoon();
  }

  function stopWatching(): void {
    watcher?.close();
    watcher = null;
  }

  function checkSoon(): void {
    if (disposed || settleTimer) return;
    settleTimer = setTimeout(() => {
      settleTimer = undefined;
      void enqueue(checkForNews).then((news) => news && !disposed && tell());
    }, WATCH_SETTLE_MS);
  }

  async function checkForNews(): Promise<boolean> {
    try {
      const { version, files } = await current();
      const edits = new Map((await findEdits(files)).map((edit) => [edit.path, edit.text]));
      const news = version !== toldVersion || !isDeepStrictEqual(edits, toldEdits);
      toldVersion = version;
      toldEdits = edits;
      return news;
    } catch {
      // Listeners load the plan again and show whatever is wrong with it.
      const news = toldVersion !== null && toldVersion !== UNREADABLE;
      if (news) toldVersion = UNREADABLE;
      return news;
    }
  }

  // ---------- The store ----------

  async function thenTell<T>(job: Promise<{ wrote: boolean; result: T }>): Promise<T> {
    const { wrote, result } = await job;
    startWatching();
    if (wrote) tell();
    return result;
  }

  function update<T>(mutate: (draft: Plan) => T): Promise<T> {
    return thenTell(alone(async (now) => {
      const draft = structuredClone(now.plan);
      const result = mutate(draft);
      if (result instanceof Promise) {
        result.catch(() => undefined);
        throw new SuperWireError("invalid", "store.update needs a plain function. Changes made after an await would be lost.");
      }
      const { changed, removed, archived } = compare(now.plan, draft);
      const paths = [...changed.keys(), ...removed];
      if (paths.length === 0) return { wrote: false, result };
      await refuseIfEditedOutside(now.files, paths);
      await save(now, changed, removed, await archiveWrites(archived));
      return { wrote: true, result };
    }));
  }

  return {
    root: base,
    exists,

    async create(name, pitch = "") {
      const title = name.trim();
      if (!title) throw new SuperWireError("invalid", "Give the game a name.");
      await thenTell(enqueue(async () => {
        await refuseInsideSuperWire(base);
        if (await exists()) throw new SuperWireError("exists", "This folder already has a game plan.");
        // A plan that was here before is gone, and must not come back as this one's accepted copy.
        snapshot = null;
        await withLock(async () => {
          const game: Game = { rev: 1, name: title, pitch: pitch.trim(), rules: [] };
          const files: Files = new Map([["game.json", game]]);
          await writeWhole(at("game.json"), toJson(game));
          const made = snapshotOf(randomUUID(), files);
          await writeAccepted(made);
          snapshot = made;
          toldVersion ??= made.version;
        });
        return { wrote: true, result: undefined };
      }));
    },

    async load() {
      const { plan } = await enqueue(current);
      startWatching();
      return structuredClone(plan);
    },

    update,

    async archive(kind, id) {
      requireId(id);
      if (kind !== "notes" && !Object.hasOwn(folders, kind)) throw new SuperWireError("invalid", `"${String(kind)}" cannot be archived.`);
      await update((draft) => {
        const items: Item[] = draft[kind];
        const index = items.findIndex((item) => item.id === id);
        if (index < 0) throw new SuperWireError("not_found", `"${id}" is not in the plan's ${kind}. It may already be archived.`);
        items.splice(index, 1);
      });
    },

    async readLocal<T>(name: string, fallback: T): Promise<T> {
      const path = localPath(name);
      const text = await readText(at(path));
      const value = text === null ? undefined : parseJson(text);
      return value === undefined ? fallback : (value as T);
    },

    async writeLocal(name, value) {
      const path = localPath(name);
      const text = toJson(value);
      await thenTell(enqueue(async () => {
        await requirePlan();
        if ((await readText(at(path))) === text) return { wrote: false, result: undefined };
        await withLock(() => writeWhole(at(path), text));
        return { wrote: true, result: undefined };
      }));
    },

    async updateLocal<T>(name: string, fallback: T, change: (value: T, plan: Plan) => T): Promise<void> {
      const path = localPath(name);
      await thenTell(alone(async ({ plan }) => {
        const before = await readText(at(path));
        const saved = before === null ? undefined : parseJson(before);
        const text = toJson(change(saved === undefined ? fallback : (saved as T), structuredClone(plan)));
        if (text === before) return { wrote: false, result: undefined };
        await writeWhole(at(path), text);
        return { wrote: true, result: undefined };
      }));
    },

    async outsideEdits() {
      const edits = await enqueue(async () => findEdits((await current()).files));
      startWatching();
      return edits.map(({ path, at: when, summary, kind }) => ({ path, at: when, summary, ...(kind === "invalid" || kind === "held" ? { broken: true } : {}) }));
    },

    async acceptOutsideEdit(path) {
      await thenTell(alone(async (now) => {
        const edit = await requireEdit(now.files, path);
        if (edit.kind === "held") throw new SuperWireError("invalid", `Nothing was accepted. ${edit.summary}`);
        if (edit.kind === "invalid") throw new SuperWireError("corrupt", `This file cannot be accepted until it is fixed. ${edit.summary}`);
        if (edit.kind === "deleted") {
          if (path === "game.json") throw new SuperWireError("invalid", "A plan cannot exist without game.json. Undo the deletion instead.");
          await save(now, new Map(), [path]);
        } else {
          await save(now, new Map([[path, acceptedValue(path, now.files.get(path), edit.value)]]), []);
        }
        return { wrote: true, result: undefined };
      }));
    },

    async revertOutsideEdit(path) {
      await thenTell(alone(async (now) => {
        const edit = await requireEdit(now.files, path);
        if (edit.kind === "held") throw new SuperWireError("invalid", `Nothing was put back. ${edit.summary}`);
        const known = now.files.get(path);
        if (known === undefined && path === "game.json") {
          throw new SuperWireError("invalid", "There is no earlier copy of game.json to go back to. Fix the file, or restore it from Git.");
        }
        await put(path, known === undefined ? null : toJson(known));
        toldEdits.delete(path);
        return { wrote: true, result: undefined };
      }));
    },

    onChange(listener) {
      // Wrapped so the same function can be added twice and removed once.
      const own = () => listener();
      listeners.add(own);
      startWatching();
      return () => {
        listeners.delete(own);
        if (listeners.size === 0) stopWatching();
      };
    },

    dispose() {
      disposed = true;
      clearTimeout(settleTimer);
      listeners.clear();
      stopWatching();
    },
  };
}

// ---------- Comparing two plans ----------

/** Finds what a draft changed, checks it and sets the new revisions on the draft itself, so callers can return its items. */
function compare(before: Plan, draft: Plan) {
  const changed: Files = new Map();
  const removed: string[] = [];
  const archived: { kind: ArchiveKind; item: Item }[] = [];

  const check = (path: string, value: Item | Game | Note[] | Layout) => {
    const result = singles[path]?.schema.safeParse(value) ?? folders[path.split("/")[0] as Folder].schema.safeParse(value);
    if (!result.success) throw new SuperWireError("invalid", `This change cannot be saved. ${path}: ${explain(result.error)}`);
    changed.set(path, plain(result.data));
  };

  // An approved submission is history. Taking it out here keeps approving and archiving in one write.
  const approved = draft.submissions.filter((submission) => submission.status === "approved");
  draft.submissions = draft.submissions.filter((submission) => submission.status !== "approved");

  for (const folder of folderNames) {
    const old = byId<Item>(folder, before[folder]);
    const now = byId<Item>(folder, draft[folder]);
    for (const [id, item] of now) {
      const was = old.get(id);
      const same = was !== undefined && sameData({ ...was, rev: 0 }, { ...item, rev: 0 });
      // Submissions have no revision.
      if (folder !== "submissions") item.rev = (was?.rev ?? 0) + (same ? 0 : 1);
      if (!same) check(`${folder}/${id}.json`, item);
    }
    for (const [id, item] of old) {
      if (now.has(id)) continue;
      removed.push(`${folder}/${id}.json`);
      archived.push({ kind: folder, item: approved.find((submission) => folder === "submissions" && submission.id === id) ?? item });
    }
  }

  const sameGame = sameData({ ...before.game, rev: 0 }, { ...draft.game, rev: 0 });
  draft.game.rev = before.game.rev + (sameGame ? 0 : 1);
  if (!sameGame) check("game.json", draft.game);

  const notes = byId<Note>("notes", draft.notes);
  for (const note of before.notes) if (!notes.has(note.id)) archived.push({ kind: "notes", item: note });
  if (!sameData(before.notes, draft.notes)) check("notes.json", draft.notes);
  if (!sameData(before.layout, draft.layout)) check("layout.json", draft.layout);
  return { changed, removed, archived };
}

function byId<T extends Item>(kind: string, items: T[]): Map<Id, T> {
  const found = new Map<Id, T>();
  for (const item of items) {
    requireId(item.id);
    if (found.has(item.id)) throw new SuperWireError("exists", `The id "${item.id}" is already used in ${kind}. Pick another.`);
    found.set(item.id, item);
  }
  return found;
}

/** What is stored when an outside edit is accepted. Hand edits rarely raise the revision, and agents rely on it. */
function acceptedValue(path: string, before: unknown, after: unknown): unknown {
  const value = structuredClone(after) as { rev?: number };
  const old = before as { rev?: number } | undefined;
  if (value.rev !== undefined) value.rev = Math.max(value.rev, (old?.rev ?? 0) + 1);
  if (path.startsWith("systems/") && before) dropOldTrust(before as System, value as System);
  return value;
}

/** Valid and proof were given to the old words, so they do not carry over unless the edit brings newer ones. */
function dropOldTrust(before: System, after: System): void {
  for (const rule of after.rules) {
    const old = before.rules.find((was) => was.id === rule.id);
    if (!old || old.text === rule.text) continue;
    const { valid, proof, build } = rule;
    dropTrust(rule);
    if (valid && !isDeepStrictEqual(old.valid, valid)) rule.valid = valid;
    if (proof && !isDeepStrictEqual(old.proof, proof)) Object.assign(rule, { proof, build });
  }
}

// ---------- Plan files ----------

type ReadFile = { ok: true; value: unknown } | { ok: false; why: string };

function readPlanFile(path: string, text: string): ReadFile {
  const [folder = "", file = ""] = path.split("/");
  const id = file.replace(/\.json$/, "");
  const schema = singles[path]?.schema ?? folders[folder as Folder].schema;
  if (!Object.hasOwn(singles, path) && !idSchema.safeParse(id).success) {
    return { ok: false, why: "The file name is not one SuperWire can use. Names are lowercase letters, digits and dashes." };
  }
  if (/^<{7} /m.test(text)) return { ok: false, why: "This file still has Git merge conflict markers in it." };
  const json = parseJson(text);
  if (json === undefined) return { ok: false, why: "This file is not valid JSON." };
  const result = schema.safeParse(json);
  if (!result.success) return { ok: false, why: `This file does not fit the plan. ${explain(result.error)}.` };
  if (!Object.hasOwn(singles, path) && (result.data as Item).id !== id) {
    return { ok: false, why: `The id inside this file must be "${id}", the same as its file name.` };
  }
  return { ok: true, value: result.data };
}

function explain(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "Something in it is wrong";
  return issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message;
}

function nameOf(path: string, value: unknown): string {
  const single = singles[path];
  if (single) return single.noun;
  const { noun, title } = folders[path.split("/")[0] as Folder];
  return `${noun} "${(value as Record<string, string>)[title] ?? ""}"`;
}

const partNames: Record<string, string> = {
  why: "the reason", when: "ship or later", statusNote: "why it is on hold or removed", build: "build state",
  stale: "changed since its test", files: "linked files", reported: "last report", rev: "revision", from: "where it starts",
  to: "where it leads", appliesTo: "what it applies to", at: "date", by: "author", no: "number", about: "what it is about",
  order: "its place", edited: "author and date", below: "the text under its rules", removedRules: "removed rules", basedOn: "revisions it was based on", replaces: "text it replaces", lookAt: "things to look at", decided: "decision",
};

function changedParts(path: string, before: unknown, after: unknown): string {
  if (path === "notes.json" || path === "layout.json") return "some entries are different";
  const [old, now] = [before as Record<string, unknown>, after as Record<string, unknown>];
  const keys = [...new Set([...Object.keys(old), ...Object.keys(now)])].filter((key) => !isDeepStrictEqual(old[key], now[key]));
  const parts = keys.filter((key) => key !== "rev" || keys.length === 1).map((key) => partNames[key] ?? key);
  return new Intl.ListFormat("en").format(parts);
}

/**
 * What an edit does to the things only a person may decide: what is off limits, Valid, and proof. A hand edit can
 * change any of them, so each is spelled out instead of hiding behind "rules".
 */
function trustNews(path: string, before: unknown, after: unknown): string[] {
  if (path.startsWith("systems/")) {
    const [old, now] = [before as System | undefined, after as System | undefined];
    const rules = new Map([...(old?.rules ?? []), ...(now?.rules ?? [])].map((rule) => [rule.id, rule.text]));
    return [
      ...statusNews("It", old, now),
      ...[...rules].flatMap(([id, text]) => {
        const [was, is] = [old, now].map((system) => system?.rules.find((rule) => rule.id === id));
        const name = `The rule "${text}"`;
        return [...statusNews(name, was, is), ...proofNews(name, was, is)];
      }),
    ];
  }
  if (path === "game.json") {
    const [old, now] = [before as Game | undefined, after as Game | undefined];
    const [was, is] = [old, now].map((game) => new Map((game?.removedRules ?? []).map((rule): [string, Decided] => [rule.text, { status: "removed", statusNote: rule }])));
    const back = (text: string): Decided | undefined => (now?.rules.includes(text) ? { status: "active" } : undefined);
    return [...new Set([...was!.keys(), ...is!.keys()])].flatMap((text) => statusNews(`The rule "${text}"`, was!.get(text), is!.get(text) ?? back(text)));
  }
  if (!path.startsWith("wires/")) return [];
  const [old, now] = [before as Trackable | undefined, after as Trackable | undefined];
  return [...statusNews("It", old, now), ...proofNews("It", old, now)];
}

type Decided = { status: Status; statusNote?: { reason: string } };
const offWords = { on_hold: "on hold", removed: "removed on purpose" };

function statusNews(name: string, was: Decided | undefined, is: Decided | undefined): string[] {
  if (was && was.status !== "active" && is?.status !== was.status) {
    const reason = was.statusNote ? ` ("${was.statusNote.reason}")` : "";
    if (!is) return [`${name} was ${offWords[was.status]}${reason}, and this deletes that decision.`];
    return [`${name} was ${offWords[was.status]}${reason} and is now ${is.status === "active" ? "back in the plan" : offWords[is.status]}.`];
  }
  if (!is || is.status === "active" || isDeepStrictEqual([was?.status, was?.statusNote], [is.status, is.statusNote])) return [];
  return [`${name} is now ${offWords[is.status]}${is.statusNote ? ` ("${is.statusNote.reason}")` : ""}.`];
}

function proofNews(name: string, was: (Trackable & { valid?: unknown }) | undefined, is: (Trackable & { valid?: unknown }) | undefined): string[] {
  if (!is) return [];
  const news: string[] = [];
  if (is.build === "proven" && !isDeepStrictEqual([was?.build, was?.proof], [is.build, is.proof])) {
    const kind = is.proof?.kind;
    news.push(kind === "human" ? "approved by a person" : kind === "studio" ? "checked in Studio by a person" : "tested");
  }
  if (is.valid && !isDeepStrictEqual(was?.valid, is.valid)) news.push("marked valid by a person");
  return news.length > 0 ? [`${name} now counts as ${news.join(" and ")}.`] : [];
}

const toJson = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
/** Drops keys set to undefined, which JSON does not keep either. */
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const sameData = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b) || isDeepStrictEqual(plain(a), plain(b));

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return undefined;
  }
}

// ---------- Paths ----------

function requireId(id: Id): void {
  const result = idSchema.safeParse(id);
  if (!result.success) throw new SuperWireError("invalid", `"${String(id)}" is not a usable id. ${explain(result.error)}.`);
}

function localPath(name: string): string {
  const id = name.replace(/\.json$/, "");
  requireId(id);
  return `local/${id}.json`;
}

function isOwnPath(path: string): boolean {
  if (path === VERSION) return true;
  const inner = path.replace(/^(local\/accepted|archive)\//, "");
  if (Object.hasOwn(singles, inner)) return true;
  const [folder = "", file = "", ...rest] = inner.split("/");
  const known = Object.hasOwn(folders, folder) || (folder === "notes" && path.startsWith("archive/"));
  return known && rest.length === 0 && /^[a-z0-9][a-z0-9-]*\.json$/.test(file);
}

async function refuseInsideSuperWire(root: string): Promise<void> {
  const starts = new Set([root, await realpath(root).catch(() => root)]);
  for (const start of starts) {
    for (let folder = start; ; folder = dirname(folder)) {
      const found = parseJson((await readText(join(folder, "package.json")).catch(() => null)) ?? "");
      if (typeof found === "object" && found !== null && "name" in found && found.name === "superwire") {
        throw new SuperWireError("invalid", "This folder is SuperWire's own code, not a game. Open your game's folder and create the plan there.");
      }
      if (dirname(folder) === folder) break;
    }
  }
}

// ---------- Disk ----------

const codeOf = (error: unknown) => (error instanceof Error && "code" in error ? String(error.code) : "");
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** Another program has the file open and does not share it. */
const isHeld = (error: unknown) => ["EPERM", "EACCES", "EBUSY"].includes(codeOf(error));

/** Virus scanners, sync tools and editors on Windows can hold a file for a moment. */
async function retry<T>(job: () => Promise<T>): Promise<T> {
  for (let wait = 10; ; wait *= 2) {
    try {
      return await job();
    } catch (error) {
      if (wait > 1000 || !isHeld(error)) throw error;
      await pause(wait);
    }
  }
}

async function readText(path: string): Promise<string | null> {
  try {
    return await retry(() => readFile(path, "utf8"));
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EISDIR"].includes(codeOf(error))) return null;
    throw error;
  }
}

const remove = (path: string) =>
  retry(() => unlink(path)).catch((error: unknown) => {
    if (codeOf(error) !== "ENOENT") throw error;
  });

const isFile = (path: string) => stat(path).then((found) => found.isFile(), () => false);

const changedAt = async (path: string) => (await stat(path).then((found) => found.mtime, () => new Date())).toISOString();

async function listJson(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true }).catch((error: unknown) => {
    if (["ENOENT", "ENOTDIR"].includes(codeOf(error))) return [];
    throw error;
  });
  return entries.filter((entry) => entry.isFile() && entry.name.endsWith(".json")).map((entry) => entry.name);
}

const listFolders = async (base: string) =>
  (await Promise.all(folderNames.map(async (folder) => (await listJson(join(base, folder))).map((name) => `${folder}/${name}`)))).flat();

/** Runs a job for every item, a few at a time, so a big plan does not open a thousand files at once. */
async function eachOf<T>(items: T[], job: (item: T) => Promise<void>): Promise<void> {
  const left = items.values();
  await Promise.all(Array.from({ length: FILES_AT_ONCE }, async () => {
    for (const item of left) await job(item);
  }));
}

/**
 * Git ignores local/, so a fresh clone does not have it, or the .gitignore that keeps the access token out of Git.
 * Other accounts on this computer are kept out of the folder, because the token would let them in as an agent.
 */
async function prepareLocal(root: string): Promise<void> {
  const local = join(root, FOLDER, "local");
  await mkdir(local, { recursive: true });
  // Windows has no such modes. A folder in someone's profile is already closed to other accounts there.
  if (process.platform !== "win32" && ((await stat(local)).mode & 0o077) !== 0) await chmod(local, 0o700);
  const ignore = join(local, ".gitignore");
  if ((await readText(ignore))?.trim() !== "*") await retry(() => writeFile(ignore, "*\n"));
}

/** Keeps two VS Code windows on the same game from writing, or undoing each other's unfinished write, at once. */
async function takeLock(path: string): Promise<() => Promise<void>> {
  const mine = `${process.pid} ${randomUUID()}`;
  let holder: string | null = null;
  let waited = 0;
  for (;;) {
    try {
      await writeFile(path, mine, { flag: "wx" });
      const taken = performance.now();
      return async () => {
        // After that long another window may be about to take it for stuck, so both have to agree on who removes it.
        if (performance.now() - taken > LOCK_WAIT_MS / 2) await dropLock(path, mine);
        else if ((await readText(path)) === mine) await remove(path);
      };
    } catch (error) {
      if (codeOf(error) !== "EEXIST" && !isHeld(error)) throw error;
      const found = await readText(path);
      if (found !== holder) [holder, waited] = [found, 0];
      if (waited >= LOCK_WAIT_MS && found === null) throw error;
      if (found !== null && (waited >= LOCK_WAIT_MS || !isRunning(found))) await dropLock(path, found);
      else await pause(LOCK_POLL_MS);
      waited += LOCK_POLL_MS;
    }
  }
}

/**
 * Removes a lock only while it still says what the caller read. Looking and removing are two steps, and a slow one
 * could remove the lock someone took in between. So whoever does it first takes a second lock, named after the first
 * one's content: as long as that is held, nobody else can remove this content and let a new lock in.
 */
async function dropLock(path: string, content: string): Promise<void> {
  const name = createHash("sha256").update(content).digest("hex").slice(0, 16);
  const release = await takeLock(`${path.replace(/\.lock$/, "")}.${name}.lock`);
  try {
    if ((await readText(path)) === content) await remove(path);
  } finally {
    await release();
  }
}

function isRunning(holder: string): boolean {
  const pid = Number(holder.split(" ")[0]);
  // Empty for the instant between creating the lock and writing to it.
  if (!pid) return true;
  // The queue already keeps this process to one job at a time, so a lock with our own number is a leftover.
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return codeOf(error) === "EPERM";
  }
}
