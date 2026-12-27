// What agents have already sent: what each submission says, and whether something is sent a second time.

import { posix } from "node:path";
import { systemsIn, touched } from "../core/changes";
import { SuperWireError, type Change, type Id, type Plan, type RuleRef, type Submission } from "../shared/types";

type AddSystem = Extract<Change, { type: "add_system" }>;
type Report = Extract<Change, { type: "report_build" }>;

/** One key for a rule or a connection, the same way everywhere: "pets/equip-3" or "pets-coins". */
export const partKey = (target: Report["target"]): string => ("wire" in target ? target.wire : `${target.system}/${target.rule}`);

/** Oldest first, so a later one can win. */
export function waitingSubmissions(plan: Plan): Submission[] {
  return plan.submissions.filter((s) => s.status === "waiting").sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

export function rejectedSubmissions(plan: Plan): Submission[] {
  const decidedAt = (s: Submission) => Date.parse(s.decided?.at ?? s.at);
  return plan.submissions.filter((s) => s.status === "rejected").sort((a, b) => decidedAt(b) - decidedAt(a));
}

/** True when this change does not belong to one system in the plan. A walkthrough runs through several, so it is shown here and on their pages. */
export function hasNoSystem(plan: Plan, change: Change): boolean {
  switch (change.type) {
    case "add_system": return !plan.systems.some((s) => s.id === change.id);
    case "add_lesson": return change.appliesTo === "game";
    case "add_game_rule": case "add_walkthrough": return true;
    case "add_section": case "edit_section": return systemsIn(plan, [change]).size === 0;
    default: return false;
  }
}

export function addsSystem(submission: Submission, ref: string): AddSystem | undefined {
  const wanted = ref.trim().toLowerCase();
  return submission.changes.find((c): c is AddSystem => c.type === "add_system" && (c.id === wanted || c.name.trim().toLowerCase() === wanted));
}

export function builtWords(change: Report): string {
  if (change.build === "not_made") return "not made";
  return change.testPassed ? "built and tested" : "built, not tested";
}

/** One change in a line, with everything it says. */
export function changeWords(change: Change): string {
  switch (change.type) {
    case "add_system": return `new system ${change.id} "${change.name}", ${change.when}: ${sentence(change.summary)} Why: ${change.why}`;
    case "edit_system": return `system ${change.system} gets ${fields(change, ["name", "summary", "why", "when", "icon"])}`;
    case "add_rule": return `new rule ${change.system}/${change.id}: ${change.text}`;
    case "edit_rule": return `rule ${change.system}/${change.rule} becomes: ${change.text}`;
    case "add_idea": return `idea for ${change.system}: ${change.text}`;
    case "add_wire": return `new connection ${change.id}: ${change.from} ${change.effect.replace("_", " ")} ${change.to}, "${change.label}"${change.detail ? `. ${change.detail}` : ""}`;
    case "edit_wire": return `connection ${change.wire} gets ${fields(change, ["effect", "label", "detail"])}`;
    case "add_lesson": return `lesson for ${change.appliesTo === "game" ? "the whole game" : refWords(change.appliesTo)}: ${sentence(change.failed)} Why: ${sentence(change.why)} Instead: ${change.instead}`;
    case "add_game_rule": return `new rule for every system: ${change.text}`;
    case "add_problem": return `problem about ${change.about.map(refWords).join(", ")}: ${sentence(change.title)} ${change.detail}`;
    case "add_walkthrough": return `new walkthrough ${change.id} "${change.name}": ${change.steps.map((step) => `${step.system}, ${step.what}`).join(" > ")}`;
    case "report_build": {
      const note = change.testPassed?.note ? ` (${change.testPassed.note})` : "";
      const files = change.files.length > 0 ? ` [files: ${change.files.join(", ")}]` : "";
      return `${partKey(change.target)} is ${builtWords(change)}${note}${files}`;
    }
    case "add_section": return `new section ${change.id} "${change.title}" in the game document${change.system ? ` about ${change.system}` : ""}: ${change.text}${change.below ? ` Under the rules: ${change.below}` : ""}`;
    case "edit_section": return `section ${change.section} of the game document gets ${fields(change, ["title", "text", "below"])}`;
    case "set_handoff": return `handoff for ${change.system}: ${change.text}`;
  }
}

const sentence = (text: string) => (/[.!?]\s*$/.test(text) ? text : `${text}.`);

export const refWords = (ref: RuleRef): string => (ref.rule ? `${ref.system}/${ref.rule}` : ref.system);

function fields<T extends Change>(change: T, names: (keyof T & string)[]): string {
  return names.filter((name) => change[name] !== undefined).map((name) => `${name} "${String(change[name])}"`).join(", ");
}

// ---------- Sent twice ----------

/** Refuses what a person already has in front of them, so they never decide the same thing twice. */
export function refuseRepeat(plan: Plan, changes: Change[]): void {
  const latest = new Map<string, { print: string; from: Submission }>();
  const waiting = waitingSubmissions(plan);
  for (const from of waiting) for (const change of from.changes) latest.set(subject(change), { print: fingerprint(change), from });

  const same = changes.flatMap((change) => {
    const found = latest.get(subject(change));
    return found?.print === fingerprint(change) ? [found.from] : [];
  });
  if (changes.length > 0 && same.length === changes.length) {
    const tested = changes.some((c) => c.type === "report_build") ? " If you changed it and tested again since, say what is new in testPassed." : "";
    throw new SuperWireError("exists", `Nothing was sent, because this is already waiting for a person: ${[...new Set(same)].map(sentWords).join(", ")}. Carry on with other work.${tested}`);
  }

  for (const change of changes) {
    if (change.type !== "add_system") continue;
    const from = waiting.find((s) => addsSystem(s, change.id) ?? addsSystem(s, change.name));
    if (from) throw new SuperWireError("exists", `Nothing was sent, because a new system "${change.name}" is already waiting for a person: ${sentWords(from)}. Read it with get_overview {"section":"waiting"}. If yours should replace it, ask the person to reject that one first.`);
  }
}

/** The same proposal is only worth deciding again once something it changes is different. */
export function refuseRejected(plan: Plan, changes: Change[]): void {
  const prints = changes.map(fingerprint);
  const items = touched(plan, changes);
  const before = rejectedSubmissions(plan).find((s) => {
    const old = new Set(s.changes.map(fingerprint));
    return prints.every((print) => old.has(print)) && items.every((id) => s.basedOn[id] === revision(plan, id));
  });
  if (!before) return;
  throw new SuperWireError("invalid", `Nothing was sent, because a person already rejected this on ${(before.decided?.at ?? before.at).slice(0, 10)}: ${sentence(before.decided?.reason ?? "no reason given")} Change it to fit that reason, or leave it.`);
}

const sentWords = (s: Submission) => `"${s.title.slice(0, 120)}" by ${s.by}, ${s.at.slice(0, 10)}`;

function revision(plan: Plan, id: Id): number | undefined {
  return id === "game" ? plan.game.rev : [...plan.systems, ...plan.wires, ...plan.sections].find((item) => item.id === id)?.rev;
}

/** A newer report or handoff replaces the one before it, so only the last one counts as waiting. */
function subject(change: Change): string {
  if (change.type === "report_build") return `made ${partKey(change.target)}`;
  if (change.type === "set_handoff") return `handoff ${change.system}`;
  return fingerprint(change);
}

/** Equal for the same words. New ids and the time of a test say nothing about what is meant. */
function fingerprint(change: Change): string {
  return JSON.stringify(change, (key, value: unknown) => {
    if (key === "id" || key === "at") return undefined;
    if (key === "files" && Array.isArray(value)) return value.map((file) => posix.normalize(String(file).trim().replaceAll("\\", "/"))).sort();
    if (typeof value === "string") return value.replace(/\s+/g, " ").trim().toLowerCase();
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)));
  });
}
