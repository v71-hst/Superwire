// Everything an agent can do. The MCP server receives this and nothing wider.
import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import { z } from "zod";
import {
  type AgentApi, type AgentIdentity, type Change, type Id, type Plan, type Store, type Submission, SuperWireError,
} from "../shared/types";
import { offLimits, readReplaced, slug, touched, validateChanges } from "./changes";
import { type Claims, heldBy } from "./claims";
import type { LinkedFiles } from "./linkedFiles";
import { systemIcons } from "../shared/systemIcons";
import { changeSchema, noteMarkSchema, ruleRefSchema } from "./schema";

type Input = Pick<Submission, "title" | "basedOn" | "changes">;

/** The plan uses these names for a person and for SuperWire's own checks. */
const RESERVED_NAMES = ["human", "check"];

const changesSchema = z.array(changeSchema);
const suggestionsSchema = z.array(
  z.strictObject({ id: z.string(), mark: noteMarkSchema, reason: z.string().trim().min(1), about: ruleRefSchema.optional() }),
);

export function createAgentApi(deps: { store: Store; claims: Claims; linked: LinkedFiles; now?: () => Date }): AgentApi {
  const { store, claims, linked, now = () => new Date() } = deps;

  /** Checks everything, then prepare() runs, then all is checked again in the same update that saves. */
  async function submit(
    who: AgentIdentity,
    kind: "report" | "change",
    input: Input & { lookAt: string[] },
    check: (plan: Plan) => void,
    prepare: (submission: Submission) => Promise<void>,
  ): Promise<Submission> {
    const { title, basedOn, changes, lookAt } = input;
    const build = (plan: Plan): Pick<Submission, "basedOn" | "replaces"> => {
      const revisions = checkRevisions(plan, basedOn, touched(plan, changes));
      check(plan);
      validateChanges(plan, changes, "agent");
      return { basedOn: revisions, replaces: readReplaced(plan, changes) };
    };
    const submission: Submission = {
      id: submissionId(title), kind, by: who.name, at: now().toISOString(), title,
      ...build(await store.load()), changes, lookAt, status: "waiting",
    };
    await prepare(submission);
    return store.update((draft) => {
      const saved = { ...submission, ...build(draft) };
      draft.submissions.push(saved);
      return saved;
    });
  }

  return {
    plan: () => store.load(),
    claims: () => claims.list(),

    async claim(who, system, action) {
      checkIdentity(who);
      if (action === "take") return claims.take(who, system);
      if (action === "renew") return claims.renew(who, system);
      await claims.release(who, system);
      return null;
    },

    async propose(who, input) {
      checkIdentity(who);
      const clean = cleanInput(input);
      if (clean.changes.some((change) => change.type === "report_build")) {
        throw new SuperWireError("invalid", "A proposal cannot report what was made. Claim the system and use submit_report for that.");
      }
      return submit(who, "change", { ...clean, lookAt: [] }, () => undefined, async (submission) => {
        const systems = touched(await store.load(), submission.changes);
        const held = (await claims.list()).filter((claim) => heldBy(claim, who) && systems.includes(claim.system));
        for (const claim of held) await claims.renew(who, claim.system);
      });
    },

    async report(who, system, input) {
      checkIdentity(who);
      await claims.require(who, system);
      const clean = { ...cleanInput(input), lookAt: input.lookAt.map((place) => place.trim()).filter(Boolean) };
      clean.changes.forEach(checkTestedFiles);
      return submit(who, "report", clean, (plan) => checkReport(plan, system, clean.changes), async (submission) => {
        await claims.renew(who, system);
        // Stamped before saving: an edit made in between then counts as a change instead of being missed.
        // Files of something that is not made may be gone, and nothing is held to them.
        const files = submission.changes.flatMap((change) => (change.type === "report_build" && change.build !== "not_made" ? change.files : []));
        if (files.length > 0) await linked.stamp(submission.id, [...new Set(files)]);
      });
    },

    async suggestNotes(who, items) {
      checkIdentity(who);
      const suggestions = parse(suggestionsSchema, items, "These suggestions");
      if (suggestions.length === 0) throw new SuperWireError("invalid", "There are no suggestions here. Add at least one.");
      await store.update((draft) => {
        for (const { id, ...suggestion } of suggestions) {
          const note = draft.notes.find((n) => n.id === id);
          if (!note) throw new SuperWireError("not_found", `There is no note "${id}". Use sort_notes to list the notes that are left.`);
          if (note.mark) throw new SuperWireError("human_only", `A person already sorted note "${id}". Leave it out and send the rest again.`);
          if (suggestion.about) checkRefExists(draft, suggestion.about);
          note.suggested = { ...suggestion, by: who.name };
        }
      });
    },
  };
}

function checkIdentity(who: AgentIdentity): void {
  const name = who.name.trim().toLowerCase();
  if (!name || !who.session) throw new SuperWireError("invalid", "The agent has to give its name when it connects.");
  if (RESERVED_NAMES.includes(name)) {
    throw new SuperWireError("invalid", `An agent cannot be called "${who.name}". Connect again under another name.`);
  }
}

function cleanInput(input: Input): Input {
  const title = input.title.trim();
  if (!title) throw new SuperWireError("invalid", "Give this a short title that says what it does.");
  const changes = parse(changesSchema, input.changes, "These changes").map(tidyFiles);
  changes.forEach(checkIcon);
  return { title, basedOn: input.basedOn, changes };
}

function parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new SuperWireError("invalid", `${what} are not in the right form. Fix this and send them again:\n${z.prettifyError(result.error)}`);
}

/** The map can only draw the icons it brings along, and shows a plain box for any other name. */
function checkIcon(change: Change): void {
  if (change.type === "add_problem") for (const option of change.options ?? []) option.changes.forEach(checkIcon);
  if ((change.type !== "add_system" && change.type !== "edit_system") || !change.icon) return;
  if ((systemIcons as readonly string[]).includes(change.icon)) return;
  throw new SuperWireError("invalid", `There is no icon "${change.icon}". Leave it out, or use one of these: ${systemIcons.join(", ")}.`);
}

/** A test stops counting when its files change. With no file to watch it would count forever. */
function checkTestedFiles(change: Change): void {
  if (change.type !== "report_build" || !change.testPassed || change.files.length > 0) return;
  throw new SuperWireError(
    "invalid",
    "A passed test needs the files that make it work, so SuperWire can tell when it has to be tested again. Add them to files. If nothing in this folder makes it work, leave out testPassed and put it in lookAt, so a person can check it in the game.",
  );
}

/** One spelling for each file. Paths that leave the workspace keep their "..", which validateChanges refuses. */
function tidyFiles(change: Change): Change {
  if (change.type !== "report_build") return change;
  const files = change.files.map((file) => posix.normalize(file.trim().replaceAll("\\", "/")));
  return { ...change, files: [...new Set(files)] };
}

/** Returns the revisions worth keeping, or refuses and lists every one that is missing or old. */
function checkRevisions(plan: Plan, basedOn: Record<Id, number>, edited: Id[]): Record<Id, number> {
  const current = new Map<Id, number>([["game", plan.game.rev]]);
  for (const item of [...plan.systems, ...plan.wires, ...plan.sections]) current.set(item.id, item.rev);

  const kept: Record<Id, number> = {};
  const wrong: string[] = [];
  const readAgain = new Set<string>();
  for (const id of new Set([...edited, ...Object.keys(basedOn)])) {
    const rev = current.get(id);
    if (rev === undefined) continue;
    // Ids come from agents, so "constructor" must not find anything.
    const read = Object.hasOwn(basedOn, id) ? basedOn[id] : undefined;
    if (read === rev) {
      kept[id] = rev;
      continue;
    }
    wrong.push(`"${id}" is at revision ${rev}, ${read === undefined ? "but basedOn does not name it" : `you read ${read}`}`);
    // A connection is read through a system it joins.
    const system = plan.systems.some((s) => s.id === id) ? id : plan.wires.find((w) => w.id === id)?.from;
    readAgain.add(plan.sections.some((s) => s.id === id) ? `read_document {"section":"${id}"}` : system === undefined ? "get_overview" : `open_system {"system":"${system}"}`);
  }
  if (wrong.length > 0) {
    throw new SuperWireError(
      "stale_revision",
      `Nothing was sent. ${wrong.join("; ")}. Read it again with ${[...readAgain].join(" and ")}, check that your changes still fit, then send them with the current revision in basedOn.`,
    );
  }
  return kept;
}

/** A claim covers one system: its rules, its handoff and the wires at either end of it. */
function checkReport(plan: Plan, system: Id, changes: Change[]): void {
  if (!plan.systems.some((s) => s.id === system)) {
    throw new SuperWireError("not_found", `There is no system "${system}". Use get_overview to see the system ids.`);
  }
  const off = offLimits(plan, { kind: "system", system });
  if (off) throw new SuperWireError("off_limits", `"${system}" has been off limits since ${off.at.slice(0, 10)} (${off.reason}). Leave it alone. Only a person can reopen it.`);

  for (const change of changes) {
    if (coveredBy(plan, system, changes, change)) continue;
    throw new SuperWireError("not_claimed", `This report is for "${system}", but it also reports on something outside it. Claim that system and send its report separately.`);
  }
}

function coveredBy(plan: Plan, system: Id, changes: Change[], change: Change): boolean {
  if (change.type === "set_handoff") return change.system === system;
  if (change.type !== "report_build") return true;
  const { target } = change;
  if (!("wire" in target)) return target.system === system;
  const added = changes.filter((c) => c.type === "add_wire");
  const wire = [...plan.wires, ...added].find((w) => w.id === target.wire);
  // A wire that does not exist is refused by validateChanges, which explains it better.
  return !wire || wire.from === system || wire.to === system;
}

function checkRefExists(plan: Plan, ref: { system: Id; rule?: Id }): void {
  const system = plan.systems.find((s) => s.id === ref.system);
  if (!system) throw new SuperWireError("not_found", `There is no system "${ref.system}". Use get_overview to see the system ids.`);
  if (ref.rule !== undefined && !system.rules.some((r) => r.id === ref.rule)) {
    throw new SuperWireError("not_found", `"${ref.system}" has no rule "${ref.rule}". Use open_system to see its rules.`);
  }
}

/**
 * Random, because the store cannot list archived ids, and two people's copies of the plan meet in Git.
 * The title is only there to make the file name readable.
 */
function submissionId(title: string): Id {
  const readable = slug(title, []).slice(0, 40).replace(/-+$/, "");
  return `${readable}-${randomBytes(8).toString("hex")}`;
}
