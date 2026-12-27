// Shared wording, and small questions about the plan that more than one screen asks.
// Nothing here touches the page, so all of it can be tested on its own.

import { slug, systemsIn, usedIds } from "../core/changes";
import { traceDesign } from "../core/trace";
import type { PanelState, Route } from "../shared/protocol";
import type { DocSection, Effect, Id, Iso, ItemRef, NoteMark, Plan, Problem, Rule, RuleRef, Status, Submission, System, Trackable, Walkthrough, Wire } from "../shared/types";

// ---------- Dates and numbers ----------

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "12 Dec", or "12 Dec 2025" when it was another year. */
export function shortDate(iso: Iso, now = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "an unknown date";
  const day = `${date.getDate()} ${MONTHS[date.getMonth()]}`;
  return date.getFullYear() === now.getFullYear() ? day : `${day} ${date.getFullYear()}`;
}

/** "just now", "4 min ago", "3 hours ago", "yesterday", then a date. */
export function ago(iso: Iso, now = new Date()): string {
  const date = new Date(iso);
  const minutes = Math.floor((now.getTime() - date.getTime()) / 60_000);
  if (Number.isNaN(minutes)) return "at an unknown time";
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (date.getTime() >= midnight) return `${count(Math.floor(minutes / 60), "hour")} ago`;
  if (date.getTime() >= midnight - 86_400_000) return "yesterday";
  return shortDate(iso, now);
}

/** count(1, "change") is "1 change", count(3, "change") is "3 changes". */
export function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "Pets", "Pets and Shop", "Pets, Shop and Eggs". */
export function listOf(items: (string | number)[]): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** Turns a stored name into one to show: "human" is "you", "check" is "SuperWire", "claude-code" is "Claude". */
export function who(by: string): string {
  if (by === "human") return "you";
  if (by === "check") return "SuperWire";
  if (/claude/i.test(by)) return "Claude";
  if (/codex/i.test(by)) return "Codex";
  return capital(by);
}

export const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

// ---------- Names for states and marks ----------

export type MarkKind = Problem["kind"] | "valid" | "none";

export const markText: Record<MarkKind, string> = {
  contradicts: "Contradicts",
  look_into: "Look into",
  valid: "Valid",
  none: "Not marked",
};

export const noteMarkText: Record<NoteMark, string> = {
  valid: "Valid",
  contradicts: "Contradicts",
  look_into: "Look into",
  done: "Already made",
  outdated: "Out of date",
};

export const statusText: Record<Status, string> = {
  active: "In the plan",
  on_hold: "On hold",
  removed: "Removed on purpose",
};

export const whenText: Record<System["when"], string> = { ship: "Before launch", later: "Later" };

export const effectText: Record<Effect, string> = {
  gives: "Gives",
  costs: "Costs",
  boosts: "Boosts",
  limits: "Limits",
  unlocks: "Unlocks",
  resets: "Resets",
  turns_into: "Turns into",
  needs: "Needs",
};

/** "On hold, 10 Dec" or "Removed on purpose, 3 Dec". Empty while the item is active. */
export function offText(item: Pick<Trackable, "status" | "statusNote">, now = new Date()): string {
  if (item.status === "active") return "";
  return item.statusNote ? `${statusText[item.status]}, ${shortDate(item.statusNote.at, now)}` : statusText[item.status];
}

export interface BuildText {
  /** One of the five state names, or the stale wording. */
  label: string;
  /** Who and when, or what to do next. */
  detail: string;
}

/** The one place that turns a build state into words. */
export function buildText(item: Trackable, now = new Date()): BuildText {
  if (item.build === "not_made") {
    return { label: "Not made", detail: item.reported ? `Checked by ${who(item.reported.by)}, ${ago(item.reported.at, now)}` : "" };
  }
  if (item.build === "connected") {
    if (item.stale) return { label: "Connected, changed since its test", detail: `Changed ${shortDate(item.stale.at, now)}, so it needs testing again` };
    return { label: "Connected", detail: item.reported ? `By ${who(item.reported.by)}, ${ago(item.reported.at, now)}. Not tested yet` : "Not tested yet" };
  }
  const { proof } = item;
  if (!proof) return { label: "Tested", detail: "" };
  const day = shortDate(proof.at, now);
  if (proof.kind === "test") return { label: "Tested", detail: `Passed ${day}, reported by ${who(proof.by)}` };
  return { label: proof.kind === "studio" ? "Checked in Studio" : "Approved by you", detail: day };
}

// ---------- Finding things in the plan ----------

export const findSystem = (plan: Plan, id: Id): System | undefined => plan.systems.find((s) => s.id === id);
export const systemName = (plan: Plan, id: Id): string => findSystem(plan, id)?.name ?? id;

export function findRule(plan: Plan, ref: RuleRef): Rule | undefined {
  return ref.rule === undefined ? undefined : findSystem(plan, ref.system)?.rules.find((r) => r.id === ref.rule);
}

export function findItem(plan: Plan, ref: ItemRef): System | Rule | Wire | undefined {
  if (ref.kind === "system") return findSystem(plan, ref.system);
  if (ref.kind === "wire") return plan.wires.find((w) => w.id === ref.wire);
  return findRule(plan, ref);
}

/** What to call a system, rule or wire on screen. */
export function itemName(plan: Plan, ref: ItemRef): string {
  if (ref.kind === "wire") {
    const wire = plan.wires.find((w) => w.id === ref.wire);
    return wire ? wireSentence(plan, wire) : ref.wire;
  }
  if (ref.kind === "rule") return findRule(plan, ref)?.text ?? ref.rule;
  return systemName(plan, ref.system);
}

/** "Eggs hatch into Pets" */
export const wireSentence = (plan: Plan, wire: Pick<Wire, "from" | "to" | "label">): string =>
  `${systemName(plan, wire.from)} ${wire.label} ${systemName(plan, wire.to)}`;

/** An id for a new wire. */
export const newWireId = (plan: Plan, from: Id, to: Id): Id => slug(`${from}-${to}`, usedIds(plan));

/** The section of the game document about a system. */
export const sectionAbout = (plan: Plan, system: Id): DocSection | undefined => plan.sections.find((s) => s.system === system);

/** "You changed it 4 min ago". Empty until there is a document. */
export function documentNews(plan: Plan, now = new Date()): string {
  const last = plan.sections.map((s) => s.edited).sort((a, b) => a.at.localeCompare(b.at)).at(-1);
  return last ? `${capital(who(last.by))} changed it ${ago(last.at, now)}` : "";
}

export function openProblems(plan: Plan): Problem[] {
  return plan.problems.filter((p) => p.status === "open").sort((a, b) => a.no - b.no);
}

export function waitingSubmissions(plan: Plan): Submission[] {
  return plan.submissions.filter((s) => s.status === "waiting").sort((a, b) => a.at.localeCompare(b.at));
}

/** Waiting submissions that have something to do with this system, its rules, or a wire that touches it. */
export const submissionsAbout = (plan: Plan, system: Id): Submission[] =>
  waitingSubmissions(plan).filter((s) => systemsIn(plan, s.changes).has(system));

/** The waiting report about this rule or wire, for showing "Waiting for your OK" next to it. */
export function waitingReport(plan: Plan, item: ItemRef): Submission | undefined {
  return waitingSubmissions(plan).find((s) => s.changes.some((c) => {
    if (c.type !== "report_build") return false;
    if ("wire" in c.target) return item.kind === "wire" && c.target.wire === item.wire;
    return item.kind === "rule" && c.target.system === item.system && c.target.rule === item.rule;
  }));
}

/** Open problems about a system, or about one rule when ref.rule is given. */
export function problemsAbout(plan: Plan, ref: RuleRef): Problem[] {
  return openProblems(plan).filter((p) => p.about.some((a) => a.system === ref.system && (ref.rule === undefined || a.rule === ref.rule)));
}

/** The mark a rule shows. An open problem wins over Valid. */
export function markOf(plan: Plan, ref: Required<RuleRef>): { kind: MarkKind; problem?: Problem } {
  const problems = problemsAbout(plan, ref);
  const problem = problems.find((p) => p.kind === "contradicts") ?? problems[0];
  if (problem) return { kind: problem.kind, problem };
  return { kind: findRule(plan, ref)?.valid ? "valid" : "none" };
}

/** Every mark a system carries, through its own problems and its active rules. */
export function marksOn(plan: Plan, system: System): Set<MarkKind> {
  const marks = new Set<MarkKind>(problemsAbout(plan, { system: system.id }).map((p) => p.kind));
  for (const rule of system.rules) if (rule.status === "active") marks.add(markOf(plan, { system: system.id, rule: rule.id }).kind);
  return marks;
}

/** "3 of 5 made" for an active system, otherwise why it is not being made. */
export function madeText(system: System, now = new Date()): string {
  if (system.status !== "active") return offText(system, now);
  const rules = system.rules.filter((r) => r.status === "active");
  if (rules.length === 0) return "No rules yet";
  const made = `${rules.filter((r) => r.build !== "not_made").length} of ${rules.length} made`;
  return system.when === "later" ? `Later, ${made}` : made;
}

/** "Pets and Shop disagree" or "Trading doesn't say". */
export function problemSubtitle(plan: Plan, problem: Problem): string {
  const names = [...new Set(problem.about.map((a) => systemName(plan, a.system)))];
  if (names.length === 0) return "About the whole game";
  if (names.length === 1) return problem.kind === "contradicts" ? `${names[0]} disagrees with itself` : `${names[0]} doesn't say`;
  return `${listOf(names)} ${problem.kind === "contradicts" ? "disagree" : "don't say"}`;
}

/** The numbers a walkthrough runs into, the same ones its own page shows. */
export function numbersOnWalk(plan: Plan, walk: Walkthrough): number[] {
  return [...new Set(traceDesign(plan, walk).steps.flatMap((step) => step.problems))].sort((a, b) => a - b);
}

// ---------- What needs the person, and where to go next ----------

export const unsortedNotes = (plan: Plan): number => plan.notes.filter((n) => !n.mark).length;

/** The number in "4 things need you". All old notes together count as one. */
export function needsYou(state: PanelState): number {
  const { plan } = state;
  if (!plan) return 0;
  return openProblems(plan).length + waitingSubmissions(plan).length + state.outsideEdits.length + (plan.notes.length > 0 ? 1 : 0) + (state.connectionError ? 1 : 0);
}

/**
 * Where to go once the current problem or submission is dealt with: the next one of the same kind,
 * then the first of the other kind, then the map. Safe to call before or after the new state arrives.
 */
export function nextStop(plan: Plan, done: Route): Route {
  const problems = openProblems(plan).map((p): Route => ({ at: "problem", problem: p.id }));
  const submissions = waitingSubmissions(plan).map((s): Route => ({ at: "submission", submission: s.id }));
  if (done.at === "problem") {
    const no = plan.problems.find((p) => p.id === done.problem)?.no ?? 0;
    const later = openProblems(plan).find((p) => p.no > no);
    const first = later ? { at: "problem" as const, problem: later.id } : problems.find((r) => r.at === "problem" && r.problem !== done.problem);
    return first ?? submissions[0] ?? { at: "map" };
  }
  const rest = submissions.filter((r) => !(done.at === "submission" && r.at === "submission" && r.submission === done.submission));
  return rest[0] ?? problems[0] ?? { at: "map" };
}

/** False once what a route shows has left the plan or has been dealt with. */
export function routeExists(plan: Plan, route: Route): boolean {
  switch (route.at) {
    case "map": case "document": return true;
    case "notes": return plan.notes.length > 0;
    case "problem": return openProblems(plan).some((p) => p.id === route.problem);
    case "system": return findSystem(plan, route.system) !== undefined;
    case "submission": return waitingSubmissions(plan).some((s) => s.id === route.submission);
    // An empty id is the page for writing a new one.
    case "walkthrough": return route.walkthrough === "" || plan.walkthroughs.some((w) => w.id === route.walkthrough);
    case "removed": return (findItem(plan, route.item)?.status ?? "active") !== "active";
  }
}

/** An on-hold or removed system opens on the screen that says why, any other on its own page. */
export function systemRoute(plan: Plan, id: Id): Route {
  const off = (findSystem(plan, id)?.status ?? "active") !== "active";
  return off ? { at: "removed", item: { kind: "system", system: id } } : { at: "system", system: id };
}
