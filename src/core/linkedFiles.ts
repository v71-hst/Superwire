import { z } from "zod";
import { SuperWireError, type FileStamp, type Id, type Iso, type Plan, type LocalStore, type StatFile, type Trackable } from "../shared/types";
import { fileStampSchema } from "./schema";

/*
 * How a report's stamps become the stamps its proof is held to
 *
 * 1. agentApi awaits stamp(submission.id, files) when a report arrives, before or after saving it.
 *    The stamps wait under the submission's id. Nothing is compared while the report waits.
 * 2. humanApi.approve does nothing about stamps, but it must apply the changes with the submission's
 *    own "by" and "at", so the item's reported.at equals submission.at. That is how the two are
 *    matched. It must also take the submission out of "waiting" in that same store.update.
 * 3. The next check() finds a rule or wire with a new test proof and gives it the stamps of the
 *    report it came from. It compares them with the files straight away, so an edit made while the
 *    report waited drops the proof.
 * 4. Any other new proof (a person's confirm, or work approved on another computer) has no stamps
 *    here, so check() records the files as they are now and leaves the proof alone.
 * 5. Stamps of a rejected report are thrown away.
 *
 * session therefore calls check() once at start, after every store.onChange, and whenever a file
 * in watched() changes. Asking for watched() again after each check keeps the list current.
 */

export interface LinkedFiles {
  /** Remembers the files of a report as they are right now. Refuses when one is not there, because a wrong path would never show a change. */
  stamp(submission: Id, files: string[]): Promise<void>;
  /** Drops proof whose files changed. Writes nothing when nothing changed. */
  check(): Promise<void>;
  /** Workspace-relative paths that some current proof depends on. */
  watched(): Promise<string[]>;
}

/** null means the file did not exist. */
type Stamps = Record<string, FileStamp | null>;

const stampsSchema = z.record(z.string(), fileStampSchema.nullable());
const waitingSchema = z.object({
  at: z.string(),
  files: stampsSchema,
  /** Its time and the items it says were tested. Missing until the submission has been seen in the plan. */
  report: z.object({ at: z.string(), tested: z.array(z.string()) }).optional(),
});
type Waiting = z.infer<typeof waitingSchema>;

const savedSchema = z.object({
  waiting: z.record(z.string(), waitingSchema),
  /** proof tells one proof of an item from the next, so a new one gets new stamps. */
  proven: z.record(z.string(), z.object({ proof: z.string(), files: stampsSchema })),
});
type Saved = z.infer<typeof savedSchema>;
/** What a changed file did to one proof. */
type Changed = Map<string, { proof: string; file: string }>;

const FILE = "stamps.json";
const DAY = 24 * 60 * 60 * 1000;
const EMPTY: Saved = { waiting: {}, proven: {} };
/** A damaged file counts as no stamps at all, the same as on a new computer. Not the parsed copy, which leaves out a file called "__proto__". */
const usable = (saved: unknown): Saved => (savedSchema.safeParse(saved).success ? (saved as Saved) : EMPTY);

export function createLinkedFiles(store: LocalStore, stat: StatFile, now: () => Date = () => new Date()): LinkedFiles {
  let last: Promise<unknown> = Promise.resolve();
  /** A check must not compare files it looked at earlier with stamps taken since, so stamp and check take turns. */
  function inTurn<T>(job: () => Promise<T>): Promise<T> {
    const run = last.then(job);
    last = run.catch(() => undefined);
    return run;
  }

  async function statAll(files: Iterable<string>): Promise<Stamps> {
    const unique = [...new Set(files)];
    return Object.fromEntries(await Promise.all(unique.map(async (file) => [file, await stat(file)] as const)));
  }

  /** Compares every proof with the files as they were found. Items whose files were not looked at are left as they are. */
  function review(plan: Plan, saved: Saved, current: Stamps): { next: Saved; changed: Changed } {
    const waiting = seeSubmissions(saved.waiting, plan);
    const next: Saved = { waiting: stillNeeded(waiting, plan, now()), proven: {} };
    const changed: Changed = new Map();

    for (const [key, item] of provenItems(plan)) {
      const proof = proofId(item);
      const known = own(saved.proven, key);
      const stamps = known?.proof === proof ? known.files : reportedStamps(waiting, key, item);
      const files = item.files.flatMap((file): [string, FileStamp | null][] => {
        const stamp = own(stamps, file);
        if (stamp !== undefined) return [[file, stamp]];
        // Never seen on this computer. A file that is not here yet gets its stamp once it arrives.
        const found = own(current, file);
        return found ? [[file, found]] : [];
      });
      next.proven[key] = { proof, files: Object.fromEntries(files) };
      const edited = files.find(([file, stamp]) => Object.hasOwn(current, file) && !same(stamp, current[file] ?? null));
      if (edited) changed.set(key, { proof, file: edited[0] });
    }
    return { next, changed };
  }

  async function check(): Promise<void> {
    if (!(await store.exists())) return;
    const plan = await store.load();
    const current = await statAll(provenItems(plan).flatMap(([, item]) => item.files));
    const saved = usable(await store.readLocal<unknown>(FILE, EMPTY));
    let { next, changed } = review(plan, saved, current);

    // Saved before the plan is touched: if that update is refused, the next check still knows the old stamps.
    if (JSON.stringify(next) !== JSON.stringify(saved)) {
      // Worked out again on what is there by then, because another window may have saved a new report's stamps.
      await store.updateLocal<unknown>(FILE, EMPTY, (latest, planNow) => {
        ({ next, changed } = review(planNow, usable(latest), current));
        return next;
      });
    }
    await drop(changed);
  }

  /** One write for each plan file, so an outside edit waiting in one never keeps a false "Tested" in the others. */
  async function drop(changed: Changed): Promise<void> {
    const at = now().toISOString();
    const refusals: unknown[] = [];
    for (const planFile of new Set([...changed.keys()].map(planFileOf))) {
      await store.update((draft) => {
        for (const [key, item] of provenItems(draft)) {
          const change = planFileOf(key) === planFile ? changed.get(key) : undefined;
          // The proof may have been replaced while the files were being looked at.
          if (!change || change.proof !== proofId(item)) continue;
          item.build = "connected";
          delete item.proof;
          item.stale = { at, file: change.file };
        }
      }).catch((error: unknown) => refusals.push(error));
    }
    if (refusals.length > 0) throw refusals[0];
  }

  return {
    async stamp(submission, files) {
      // Taken before waiting for a turn, so a slow check cannot hide an edit.
      const at = now().toISOString();
      const stamps = await statAll(files);
      const missing = files.filter((file) => own(stamps, file) === null);
      if (missing.length > 0) {
        throw new SuperWireError(
          "invalid",
          `Nothing was sent. ${missing.map((file) => `"${file}"`).join(", ")} ${missing.length === 1 ? "is not a file" : "are not files"} in this workspace. Write each path from the workspace folder with forward slashes, name files and not folders, then send it again.`,
        );
      }
      await inTurn(() => store.updateLocal<unknown>(FILE, EMPTY, (latest, plan) => {
        const saved = usable(latest);
        return { ...saved, waiting: seeSubmissions({ ...saved.waiting, [submission]: { at, files: stamps } }, plan) };
      }));
    },
    check: () => inTurn(check),
    async watched() {
      if (!(await store.exists())) return [];
      const items = provenItems(await store.load());
      return [...new Set(items.flatMap(([, item]) => item.files))].sort();
    },
  };
}

const ruleKey = (system: Id, rule: Id) => `${system}/${rule}`;
const wireKey = (wire: Id) => `wire:${wire}`;
/** The rules of one system share a file, and every wire has its own. */
const planFileOf = (key: string) => key.split("/")[0] ?? key;

/** On hold and removed items count too, so reopening one never brings back proof that no longer holds. */
function provenItems(plan: Plan): [string, Trackable][] {
  const all: [string, Trackable][] = [
    ...plan.systems.flatMap((system) => system.rules.map((rule): [string, Trackable] => [ruleKey(system.id, rule.id), rule])),
    ...plan.wires.map((wire): [string, Trackable] => [wireKey(wire.id), wire]),
  ];
  return all.filter(([, item]) => item.build === "proven");
}

/** reported.at is part of it because an agent may give two test runs the same time. */
function proofId({ proof, reported }: Trackable): string {
  return [proof?.kind, proof?.by, proof?.at, reported?.at].join("|");
}

/** Notes which items each waiting report covers, since the submission is archived once it is decided. */
function seeSubmissions(waiting: Record<Id, Waiting>, plan: Plan): Record<Id, Waiting> {
  return Object.fromEntries(Object.entries(waiting).map(([id, entry]) => {
    const submission = plan.submissions.find((s) => s.id === id);
    if (!submission) return [id, entry];
    const tested = submission.changes.flatMap((change) => {
      if (change.type !== "report_build" || !change.testPassed) return [];
      return ["wire" in change.target ? wireKey(change.target.wire) : ruleKey(change.target.system, change.target.rule)];
    });
    return [id, { ...entry, report: { at: submission.at, tested } }];
  }));
}

/** Keeps undecided reports. One never seen in the plan may still be on its way, but not for a whole day. */
function stillNeeded(waiting: Record<Id, Waiting>, plan: Plan, now: Date): Record<Id, Waiting> {
  const undecided = new Set(plan.submissions.filter((s) => s.status === "waiting").map((s) => s.id));
  return Object.fromEntries(Object.entries(waiting).filter(([id, entry]) =>
    undecided.has(id) || (!entry.report && now.getTime() - Date.parse(entry.at) < DAY)));
}

function reportedStamps(waiting: Record<Id, Waiting>, key: string, item: Trackable): Stamps {
  if (item.proof?.kind !== "test") return {};
  const source = Object.values(waiting).find(({ report }) => report?.at === item.reported?.at && report?.tested.includes(key));
  return source?.files ?? {};
}

/** Paths and ids come from agents, so "constructor" must not find anything. */
function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function same(a: FileStamp | null, b: FileStamp | null): boolean {
  return a === null || b === null ? a === b : a.mtimeMs === b.mtimeMs && a.size === b.size;
}
