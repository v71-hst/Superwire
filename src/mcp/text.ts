// Turns plan data into the short plain text agents read. Pure functions: no clock, no storage.
// Replies have a hard size limit, so anything left out is counted and the call that shows it is given.

import { offLimits, systemsIn } from "../core/changes";
import {
  SuperWireError,
  type Claim, type DocSection, type Game, type Id, type Lesson, type Plan, type Problem, type Rule, type RuleRef, type Status,
  type Submission, type System, type Trackable, type TraceDesign, type Walkthrough, type Wire,
} from "../shared/types";
import { plainWriting } from "../core/writing";
import { builtWords, changeWords, hasNoSystem, partKey, refWords, rejectedSubmissions, waitingSubmissions } from "./sent";

/** Four characters count as one token. */
export const OVERVIEW_LIMIT = 500 * 4;
export const SYSTEM_LIMIT = 1500 * 4;
const LIST_LIMIT = 1000 * 4;

export const OVERVIEW_SECTIONS = ["pitch", "game_rules", "working", "off_limits", "problems", "systems", "waiting", "rejections", "walkthroughs"] as const;
export type OverviewSection = (typeof OVERVIEW_SECTIONS)[number];

export const SYSTEM_SECTIONS = [
  "off_limits", "rejection", "waiting", "problems", "rules", "lessons", "about", "handoff", "document",
  "connections", "connected_rules", "game_rules", "ideas",
] as const;
export type SystemSection = (typeof SYSTEM_SECTIONS)[number];

interface Now { claims: Claim[]; now: Date; page?: number }

// ---------- Overview ----------

export function overviewText(plan: Plan, opts: Now & { section?: OverviewSection }): string {
  const active = shipFirst(plan.systems.filter((s) => s.status === "active"));
  const tracked = liveParts(plan);
  const open = plan.problems.filter((p) => p.status === "open");
  const waiting = waitingSubmissions(plan);
  // The page of a system shows what was sent about that system.
  const homeless = (s: Submission) => s.changes.some((change) => hasNoSystem(plan, change));
  const made = tracked.filter((t) => t.build !== "not_made").length;
  const proven = tracked.filter((t) => t.build === "proven").length;

  const head = [
    `${clip(plan.game.name, 80)}, game rev ${plan.game.rev}`,
    `${count(active.length, "system")} in the plan. Of ${count(tracked.length, "rule and connection", "rules and connections")}, ${made} made and ${proven} proven. ${count(open.length, "open problem")}. ${count(waiting.length, "submission")} waiting for a person.`,
    active.length > 0 ? "Next: whats_left to pick work, then open_system before you touch it." : "The plan has no systems yet. Suggest them with propose_change.",
    ...(plan.sections.length > 0 ? [`The person also wrote a game document of ${count(plan.sections.length, "section")}: read_document.`] : []),
  ].join("\n");

  const sections: Section<OverviewSection>[] = [
    { key: "pitch", title: "The game", share: 170, items: textItem(plan.game.pitch) },
    { key: "game_rules", title: "Rules for every system", share: 170, items: plan.game.rules.map(plain) },
    { key: "working", title: "Being worked on", share: 100, items: opts.claims.map((c) => line((agent) => `${c.system} by ${agent}, ${minutesLeft(c, opts.now)} min left`, c.agent)) },
    { key: "off_limits", title: "Off limits, do not change or re-create", share: 170, items: allOffLimits(plan) },
    { key: "problems", title: "Open problems", share: 170, items: open.map((p) => plain(`#${p.no} ${kindWord(p.kind)}: ${p.title}`)) },
    { key: "systems", title: "Systems", share: 450, items: active.map((s) => systemLine(plan, s)) },
    { key: "waiting", title: "New and waiting for a person, do not send again", share: 0, items: waiting.filter(homeless).map((s) => waitingLine(plan, s)) },
    { key: "rejections", title: "Rejected by a person", share: 0, items: rejectedSubmissions(plan).filter(homeless).map((s) => rejectionLine(plan, s)) },
    { key: "walkthroughs", title: "Walkthroughs, for trace_design", share: 0, items: plan.walkthroughs.map((w) => plain(`${w.id}: ${w.name}`)) },
  ];
  return render({ head, sections, limit: OVERVIEW_LIMIT, longest: 160, section: opts.section, page: opts.page, tool: "get_overview", args: {} });
}

function systemLine(plan: Plan, system: System): Line {
  const rules = system.rules.filter((r) => r.status === "active");
  const made = rules.filter((r) => r.build !== "not_made").length;
  const nos = problemsAbout(plan.problems, (ref) => ref.system === system.id).map((p) => `#${p.no}`);
  return line((name) => `${system.id}: ${name}, ${system.when}, ${made} of ${count(rules.length, "rule")} made${nos.length ? `, problems ${nos.join(" ")}` : ""}`, system.name);
}

// ---------- One system ----------

export function systemText(plan: Plan, id: Id, opts: Now & { session: string; section?: SystemSection }): string {
  const system = plan.systems.find((s) => s.id === id);
  if (!system) throw new SuperWireError("not_found", `There is no system "${id}". Use get_overview to see the system ids.`);

  const wires = plan.wires.filter((w) => w.from === id || w.to === id);
  const activeWires = wires.filter((w) => w.status === "active");
  const nextTo = [...new Set(wires.map((w) => (w.from === id ? w.to : w.from)))].filter((other) => other !== id)
    .flatMap((other) => plan.systems.find((s) => s.id === other) ?? []);
  const nextToActive = nextTo.filter((s) => s.status === "active" && activeWires.some((w) => w.from === s.id || w.to === s.id));

  const own = plan.submissions.filter((s) => systemsIn(plan, s.changes).has(id));
  const rejection = lastRejection(own);
  const waiting = waitingSubmissions(plan).filter((s) => own.includes(s));
  const sent = sentAbout(plan);
  const lessons = plan.lessons.filter((l) => l.appliesTo === "game" || l.appliesTo.system === id);

  const sections: Section<SystemSection>[] = [
    { key: "off_limits", title: "Off limits, do not change, report on or re-create", share: 450, items: [...offLimitsAround(system, wires, nextTo), ...offLimitsGameRules(plan.game)] },
    { key: "rejection", title: "Last rejection, fix this first", share: 400, items: rejection ? [rejectionLine(plan, rejection)] : [] },
    { key: "waiting", title: "Already waiting for a person, do not send or build again", share: 400, items: waiting.map((s) => waitingLine(plan, s)) },
    { key: "problems", title: "Open problems, a person decides these", share: 300, items: problemsAbout(plan.problems, (ref) => ref.system === id).map(problemLine) },
    { key: "rules", title: "Rules", share: 800, items: system.rules.filter((r) => r.status === "active").map((r) => ruleLine(plan, system, r, sent)) },
    { key: "lessons", title: "Lessons, do not repeat these", share: 500, items: lessons.map(lessonLine) },
    { key: "about", title: "About", share: 350, items: [...textItem(system.summary), ...textItem(system.why && `Why: ${system.why}`)] },
    { key: "handoff", title: "Last handoff", share: 300, items: system.handoff ? [plain(`${system.handoff.by}, ${day(system.handoff.at)}: ${system.handoff.text}`)] : [] },
    { key: "document", title: "From the person's game document, where the rules above win", share: 300, items: plan.sections.filter((s) => s.system === id).flatMap(writingLines) },
    { key: "connections", title: "Connections", share: 300, items: activeWires.map((w) => wireLine(w, sent)) },
    { key: "connected_rules", title: "Rules of connected systems", share: 300, items: nextToActive.flatMap((s) => s.rules.filter((r) => r.status === "active").map((r) => {
      const words = [buildWord(r), ...(sent.get(`${s.id}/${r.id}`) ?? []), ...contradictions(plan.problems, s, r)].join("; ");
      return line((text) => `${s.id}/${r.id} (${words}): ${text}`, r.text);
    })) },
    { key: "game_rules", title: "Rules for every system", share: 0, items: plan.game.rules.map(plain) },
    { key: "ideas", title: "Ideas, not agreed yet", share: 0, items: system.ideas.map(plain) },
  ];
  return render({
    head: systemHead(system, opts), sections, limit: SYSTEM_LIMIT, longest: 400,
    section: opts.section, page: opts.page, tool: "open_system", args: { system: id },
  });
}

function systemHead(system: System, opts: Now & { session: string }): string {
  const claim = opts.claims.find((c) => c.system === system.id);
  const lines = [`${clip(system.name, 80)} (${system.id}), ${system.when === "ship" ? "needed to ship" : "for later"}`];
  if (system.status !== "active") {
    lines.push(clip(`THE WHOLE SYSTEM IS OFF LIMITS. ${statusWords(system)}`, 300), "Pick other work with whats_left.");
    return lines.join("\n");
  }
  lines.push(`Pass basedOn {"${system.id}": ${system.rev}}, plus the rev of every connection you change.`);
  if (!claim) lines.push("Nobody has claimed it. Claim it before you build.");
  else if (claim.session === opts.session) lines.push(`You have claimed it, ${minutesLeft(claim, opts.now)} min left.`);
  else lines.push(`Claimed by ${clip(claim.agent, 60)} for ${minutesLeft(claim, opts.now)} more min. Pick other work with whats_left.`);
  return lines.join("\n");
}

function ruleLine(plan: Plan, system: System, rule: Rule, sent: Map<string, string[]>): Line {
  const marks = [...lookInto(plan.problems, system, rule), ...(rule.valid ? ["valid"] : []), ...contradictions(plan.problems, system, rule)];
  const words = [buildWord(rule), ...(sent.get(`${system.id}/${rule.id}`) ?? []), marks.join(", ") || "not marked"].join("; ");
  return withFiles(rule, (text) => `${rule.id} (${words}): ${text}`, rule.text);
}

const openAbout = (problems: Problem[], system: System, rule: Rule, kind: Problem["kind"]) =>
  problemsAbout(problems, (ref) => ref.system === system.id && ref.rule === rule.id).filter((p) => p.kind === kind);

const lookInto = (problems: Problem[], system: System, rule: Rule) => openAbout(problems, system, rule, "look_into").map((p) => `look into #${p.no}`);

/** A clash is only ever named together with what it means for the agent. */
function contradictions(problems: Problem[], system: System, rule: Rule): string[] {
  const nos = openAbout(problems, system, rule, "contradicts").map((p) => `#${p.no}`);
  return nos.length ? [`contradicts ${nos.join(" and ")}, DO NOT BUILD this rule until a person settles it`] : [];
}

function wireLine(wire: Wire, sent: Map<string, string[]>): Line {
  const words = [buildWord(wire), ...(sent.get(wire.id) ?? [])].join("; ");
  return withFiles(wire, (detail) => `${wire.id} rev ${wire.rev} (${words}): ${effectWords(wire)}${detail && `. ${detail}`}`, wire.detail ?? "");
}

function lessonLine(lesson: Lesson): Line {
  const about = lesson.appliesTo === "game" ? "Whole game" : lesson.appliesTo.rule ?? "This system";
  return line((why, failed, instead) => `${about}: ${sentence(failed)} Why: ${sentence(why)} Instead: ${instead}`, lesson.why, lesson.failed, lesson.instead);
}

function offLimitsAround(system: System, wires: Wire[], nextTo: System[]): Line[] {
  return [
    ...(system.status === "active" ? [] : [offLine(() => "This whole system", "", system)]),
    ...system.rules.filter(isOff).map((r) => offLine((text) => `Rule ${r.id} "${text}"`, r.text, r)),
    ...wires.filter(isOff).map((w) => offLine((words) => `Connection ${w.id} (${words})`, effectWords(w), w)),
    ...nextTo.filter(isOff).map((s) => offLine((name) => `System ${s.id} "${name}" and its connections`, s.name, s)),
  ];
}

function allOffLimits(plan: Plan): Line[] {
  return [
    ...plan.systems.filter(isOff).map((s) => offLine((name) => `${s.id} "${name}"`, s.name, s)),
    ...plan.systems.flatMap((s) => s.rules.filter(isOff).map((r) => offLine((text) => `${s.id}/${r.id} "${text}"`, r.text, r))),
    ...plan.wires.filter(isOff).map((w) => offLine(() => `Connection ${w.id}`, "", w)),
    ...offLimitsGameRules(plan.game),
  ];
}

const offLimitsGameRules = (game: Game): Line[] =>
  (game.removedRules ?? []).map((rule) => offLine((text) => `Rule for every system "${text}"`, rule.text, { status: "removed", statusNote: rule }));

/** The date and reason say more than the last words of a long rule, so the rule is shortened first. */
function offLine(what: (name: string) => string, name: string, item: Off): Line {
  return line((text, reason) => `${what(text)}: ${statusWords(item, reason)}`, name, item.statusNote?.reason ?? "");
}

// ---------- What agents have sent ----------

function waitingLine(plan: Plan, s: Submission): Line {
  return line((title, contents) => `"${title}" by ${s.by}, ${day(s.at)}: ${contents}`, s.title, contentsOf(plan, s));
}

function rejectionLine(plan: Plan, s: Submission): Line {
  return line(
    (contents, title, reason) => `${day(s.decided?.at ?? s.at)} "${title}": ${sentence(reason)} It asked for: ${contents}`,
    contentsOf(plan, s), s.title, s.decided?.reason ?? "no reason given",
  );
}

/** What no system's page shows comes first, so shortening keeps it. */
function contentsOf(plan: Plan, submission: Submission): string {
  const first = submission.changes.filter((change) => hasNoSystem(plan, change));
  return [...first, ...submission.changes.filter((change) => !first.includes(change))].map(changeWords).join("; ");
}

/** What is waiting about each rule and connection, so nobody builds it again. A newer report replaces an older one. */
function sentAbout(plan: Plan): Map<string, string[]> {
  const reports = new Map<string, string>();
  const edits = new Map<string, string>();
  for (const { by, changes } of waitingSubmissions(plan)) {
    for (const change of changes) {
      if (change.type === "report_build") reports.set(partKey(change.target), `${by} reported it ${builtWords(change)}, waiting for a person`);
      else if (change.type === "edit_rule") edits.set(`${change.system}/${change.rule}`, `${by} suggested new words, waiting for a person`);
      else if (change.type === "edit_wire") edits.set(change.wire, `${by} suggested a change, waiting for a person`);
    }
  }
  return new Map([...new Set([...reports.keys(), ...edits.keys()])].map((key) => [key, [reports.get(key), edits.get(key)].filter((words) => words !== undefined)]));
}

/** Only the newest decision counts: a later approval clears an earlier rejection. */
function lastRejection(submissions: Submission[]): Submission | undefined {
  const decidedAt = (s: Submission) => Date.parse(s.decided?.at ?? s.at);
  const newest = submissions.filter((s) => s.status !== "waiting").sort((a, b) => decidedAt(b) - decidedAt(a))[0];
  return newest?.status === "rejected" ? newest : undefined;
}

// ---------- The game document ----------

/** For reading along with a system. read_document has the exact words, for changing them. */
function writingLines(section: DocSection): Line[] {
  const words = [section.text, section.below ?? ""].flatMap((text) => plainWriting(text).split("\n")).filter((text) => text.trim() !== "");
  return words.map((text) => plain(text.replace(/^\s*\u2022 /, "")));
}

/** Its sections, or every word of one. */
export function documentText(plan: Plan, opts: { section?: Id; page?: number }): string {
  const { section: id, page } = opts;
  if (plan.sections.length === 0) return "The person has not started a game document. The plan's rules are all there is: use get_overview.";
  if (id === undefined) {
    const items = plan.sections.map((s) => ({
      text: line((start) => `${s.id} rev ${s.rev}: ${s.title}${s.system ? `, about ${s.system}` : ""}${start ? `. ${start}` : ". Nothing written yet"}`, clip(writingLines(s).map((l) => l.full.slice(2)).join(" "), 160)).full,
    }));
    const missing = plan.systems.filter((s) => s.status === "active" && !plan.sections.some((d) => d.system === s.id)).map((s) => s.id);
    const head = [
      `The game document of ${clip(plan.game.name, 80)}, ${count(items.length, "section")}. It is the person's own writing. Where it differs from a rule in the plan, the rule wins: tell the person, or raise it with add_problem.`,
      `Read one with read_document {"section": "${plan.sections[0]!.id}"}.${missing.length > 0 ? ` Not written about yet: ${clip(missing.join(", "), 300)}.` : ""}`,
    ].join("\n");
    return paged(head, items, SYSTEM_LIMIT, page, (next) => call("read_document", { page: next }));
  }
  const section = plan.sections.find((s) => s.id === id || s.system === id);
  if (!section) throw new SuperWireError("not_found", `The game document has no section "${id.slice(0, 80)}". read_document without a section lists them.`);
  const system = plan.systems.find((s) => s.id === section.system);
  const off = system && isOff(system) ? `Its system ${system.id} is off limits, so leave this section alone too. ${clip(statusWords(system), 300)}` : undefined;
  const head = [
    `${clip(section.title, 120)} (${section.id}), rev ${section.rev}.${system ? ` The rules of ${system.id} are shown in it from the plan: open_system {"system":"${system.id}"}.` : ""}`,
    off ?? `To suggest other words, use propose_change with edit_section and basedOn {"${section.id}": ${section.rev}}. Give the whole text back with your change in it, and leave the rest as the person wrote it.`,
    "Every line below starts with \"> \", which is not part of the writing.",
  ].join("\n");
  const quoted = (text: string) => (text === "" ? [{ text: "> (nothing yet)" }] : text.split("\n").map((l) => ({ text: `> ${l}` })));
  const items = [
    ...(section.system ? [{ text: "\ntext, above the rules:" }] : [{ text: "\ntext:" }]), ...quoted(section.text),
    ...(section.below ? [{ text: "\nbelow, under the rules:" }, ...quoted(section.below)] : []),
  ];
  return paged(head, items, SYSTEM_LIMIT, page, (next) => call("read_document", { section: section.id, page: next }));
}

// ---------- What is left ----------

export function whatsLeftText(plan: Plan, opts: Now & { session: string }): string {
  const reported = new Set(waitingSubmissions(plan).flatMap((s) => s.changes.flatMap((c) => (c.type === "report_build" ? [partKey(c.target)] : []))));
  let waiting = 0;
  let contested = 0;
  let left = 0;
  const items = shipFirst(plan.systems).flatMap((system) => {
    if (offLimits(plan, { kind: "system", system: system.id })) return [];
    const problems = problemsAbout(plan.problems, (ref) => ref.system === system.id);
    const lines: string[] = [];
    const add = (key: string, item: Trackable, what: string, words: string, clash: string[] = []) => {
      const todo = todoWord(item);
      if (!todo) return;
      if (reported.has(key)) waiting++;
      else if (clash.length > 0) {
        contested++;
        lines.push(bullet(`${clash.join(", ")}: ${what}: ${words}`));
      } else {
        left++;
        lines.push(bullet(`${todo}: ${what}: ${words}`));
      }
    };
    for (const rule of system.rules) {
      if (offLimits(plan, { kind: "rule", system: system.id, rule: rule.id })) continue;
      const marks = lookInto(problems, system, rule).join(", ");
      add(`${system.id}/${rule.id}`, rule, `rule ${rule.id}${marks && ` (${marks})`}`, rule.text, contradictions(problems, system, rule));
    }
    for (const wire of plan.wires) {
      if (wire.from === system.id && !offLimits(plan, { kind: "wire", wire: wire.id })) add(wire.id, wire, `connection ${wire.id}`, effectWords(wire));
    }
    if (system.rules.length === 0) {
      left++;
      lines.push("- has no rules yet: suggest them with propose_change");
    }
    const under = `${clip(system.name, 80)} (${system.id}), ${system.when}${claimWords(system.id, opts)}`;
    // The first line carries the system's name, so a page never ends on a bare title.
    return lines.map((text, i) => ({ under, text: i === 0 ? `${under}\n${text}` : text }));
  });

  const notes = [
    waiting && `${count(waiting, "more item")} reported and waiting for a person.`,
    contested && `${count(contested, "rule")} marked DO NOT BUILD, because a person has to settle a contradiction first.`,
  ].filter(Boolean).map((note) => ` ${note}`).join("");
  if (left === 0 && contested === 0) return `Nothing is left to build.${notes} Suggest what comes next with propose_change.`;
  const head = left === 0
    ? `Nothing is left that you can build now.${notes}`
    : `${count(left, "thing")} left, what the game needs to ship first.${notes} Open a system with open_system and claim it before you build.`;
  return paged(head, items, LIST_LIMIT, opts.page, (page) => call("whats_left", { page }));
}

function claimWords(system: Id, opts: Now & { session: string }): string {
  const claim = opts.claims.find((c) => c.system === system);
  if (!claim) return "";
  return claim.session === opts.session ? ", claimed by you" : `, claimed by ${clip(claim.agent, 60)} for ${minutesLeft(claim, opts.now)} min`;
}

function todoWord(item: Trackable): string | null {
  if (item.build === "not_made") return "not made";
  if (item.build === "proven") return null;
  return item.stale ? "changed since its test, test it again" : "made, needs a test";
}

// ---------- Tracing a walkthrough ----------

export function traceText(plan: Plan, walk: Pick<Walkthrough, "name" | "steps">, trace: ReturnType<TraceDesign>, page?: number): string {
  const unclear: number[] = [];
  const steps = trace.steps.map((step, i) => {
    const name = plan.systems.find((s) => s.id === step.system)?.name;
    const lines = [`${i + 1}. ${name ? `${clip(name, 80)} (${step.system})` : step.system}: ${oneLine(step.what)}`];
    for (const no of step.problems) lines.push(`   Problem #${no}: ${oneLine(plan.problems.find((p) => p.no === no)?.title ?? "")}`);
    for (const note of step.notes) lines.push(`   ${oneLine(note)}`);
    const wire = plan.wires.find((w) => w.id === step.wire);
    if (wire) lines.push(`   Joined to the next step by ${wire.id} (${buildWord(wire)}): ${oneLine(effectWords(wire))}`);
    const gap = !wire && (trace.steps[i + 1]?.system ?? step.system) !== step.system;
    if (gap) lines.push("   Nothing in the plan leads to the next step.");
    if (gap || step.problems.length > 0 || step.notes.length > 0) unclear.push(i + 1);
    return lines.join("\n");
  });
  const found = trace.found.map((f) => bullet(`${kindWord(f.kind)}: ${sentence(f.title)} ${f.detail}`));
  const verdict = [
    found.length > 0 && `${count(found.length, "new problem")} found. Fix the design with propose_change before you build.`,
    unclear.length > 0 && `Not ready to build: sort out what is written under step ${someNumbers(unclear)} first.`,
  ].filter(Boolean).join(" ");
  const head = `${clip(walk.name, 80)}, ${count(steps.length, "step")}. ${verdict || "No problems found."}`;
  return paged(head, [...found, ...steps].map((text) => ({ text })), SYSTEM_LIMIT, page, (next) => `the same trace_design call with "page": ${next}`);
}

const someNumbers = (nos: number[]) => (nos.length > 10 ? `${nos.slice(0, 10).join(", ")} and ${nos.length - 10} more` : nos.join(", "));

// ---------- Old notes ----------

export function notesText(plan: Plan, page?: number): string {
  const undecided = plan.notes.filter((n) => !n.mark);
  const unsorted = undecided.filter((n) => !n.suggested);
  const suggested = undecided.length - unsorted.length;
  const waiting = suggested ? ` ${count(suggested, "note")} with a suggestion, waiting for a person.` : "";
  if (unsorted.length === 0) return `No notes left to sort.${waiting}`;
  const items = unsorted.map((n) => {
    const from = `${n.source}${n.line ? `:${n.line}` : ""}`;
    return { text: bullet(`${n.id} (${clip(from, 200)}): ${clip(n.text, 500, `the rest is in ${clip(from, 200)}`)}`) };
  });
  const head = `${count(unsorted.length, "note")} to sort.${waiting} Compare each with the plan and send your suggestions with sort_notes. Sorted notes leave this list, so ask for page 1 again after sending.`;
  return paged(head, items, LIST_LIMIT, page, (next) => call("sort_notes", { page: next }));
}

// ---------- Fitting text into a limit ----------

interface Line {
  /** Put together when first read: a reply with one section never needs the lines of the others. */
  readonly full: string;
  /** Fits in max characters. Says so where something was cut. */
  short(max: number): string;
}

/** A text that is cut in a line keeps at least this much. */
const SHORTEST = 40;

/** words puts the line together from texts that may be cut to make it fit, the least important one first. */
function line(words: (...texts: string[]) => string, ...texts: string[]): Line {
  const build = (parts: string[]) => bullet(words(...parts));
  let full: string | undefined;
  return {
    get full() { return (full ??= build(texts)); },
    short(max) {
      const parts = texts.map(oneLine);
      for (const [i, text] of parts.entries()) {
        const over = build(parts).length - max;
        if (over > 0) parts[i] = clip(text, Math.max(SHORTEST, text.length - over));
      }
      return clip(build(parts), max);
    },
  };
}

const plain = (text: string): Line => line((words) => words, text);

/** A report replaces the whole list of files, so the full line names every one. */
function withFiles(item: Trackable, words: (text: string) => string, text: string): Line {
  const naming = (most: number) => line((now) => words(now) + filesWords(item, most), text);
  const all = naming(Infinity);
  return { get full() { return all.full; }, short: naming(2).short };
}

interface Section<Key extends string> {
  key: Key;
  title: string;
  items: Line[];
  /** Characters this section gets before the leftover space is shared out. */
  share: number;
}

interface Reply<Key extends string> {
  head: string;
  sections: Section<Key>[];
  limit: number;
  /** Longest single item before it is shortened. Asking for one section never shortens. */
  longest: number;
  section?: Key;
  page?: number;
  tool: string;
  args: Record<string, string>;
}

function render<Key extends string>(reply: Reply<Key>): string {
  const { head, limit, tool, args } = reply;
  if (reply.section) {
    const section = reply.sections.find((s) => s.key === reply.section);
    if (!section || section.items.length === 0) return `${head}\n\n${section?.title ?? reply.section}: nothing here.`;
    return paged(`${head}\n\n${section.title}`, section.items.map((item) => ({ text: item.full })), limit, reply.page, (page) => call(tool, { ...args, section: section.key, page }));
  }
  if (reply.page && reply.page > 1) throw new SuperWireError("invalid", `Pages belong to one section. Add "section", one of: ${reply.sections.map((s) => s.key).join(", ")}.`);

  const parts = reply.sections.filter((s) => s.items.length > 0).map((s) => {
    const items = s.items.map((item) => item.short(reply.longest));
    const note = (shown: number) => {
      const hidden = items.length - shown;
      const short = items.slice(0, shown).filter((item, i) => item !== s.items[i]?.full).length;
      const cut = [hidden && `${hidden} more`, short && `${short} shortened`].filter(Boolean).join(", ");
      return cut ? `\n(${cut}: ${call(tool, { ...args, section: s.key })})` : "";
    };
    return { ...s, items, note, shown: 0, used: 0 };
  });
  const textOf = (p: (typeof parts)[number]) => `\n\n${p.title}:${p.items.slice(0, p.shown).map((item) => `\n${item}`).join("")}${p.note(p.shown)}`;

  let length = head.length + parts.reduce((sum, p) => sum + textOf(p).length, 0);
  const addNext = (part: (typeof parts)[number], cap: number): boolean => {
    const size = (part.items[part.shown]?.length ?? Infinity) + 1;
    if (part.used + size > cap || size === Infinity) return false;
    const before = textOf(part).length;
    part.shown++;
    // Measured with its note, which changes with every item and goes away with the last one.
    const grown = length + textOf(part).length - before;
    if (grown >= limit) {
      part.shown--;
      return false;
    }
    part.used += size;
    length = grown;
    return true;
  };
  for (const part of parts) while (addNext(part, part.share));
  // The space left over goes round one item at a time, so one long section cannot push out the rest.
  let growing = parts;
  while (growing.length > 0) growing = growing.filter((part) => addNext(part, Infinity));

  return head + parts.map(textOf).join("");
}

interface PageItem {
  text: string;
  /** The heading this belongs to. Repeated when a new page starts below it. */
  under?: string;
}

/** Nothing is shortened here: an item longer than a page carries on over the next one. */
function paged(head: string, items: PageItem[], limit: number, page = 1, next: (page: number) => string): string {
  const room = limit - 1 - head.length - `\n(Page 9999 of 9999. Next: ${next(9999)})`.length;
  const pages: string[] = [];
  let current = "";
  for (const { text, under } of items) {
    const again = under ? `\n${under}, continued` : "";
    for (const part of split(text, room - 1 - again.length)) {
      if (current && current.length + part.length + 1 > room) {
        pages.push(current);
        current = under && part.startsWith(under) ? "" : again;
      }
      current += `\n${part}`;
    }
  }
  pages.push(current);
  const body = pages[page - 1];
  if (body === undefined) throw new SuperWireError("invalid", `There ${pages.length === 1 ? "is only 1 page" : `are only ${pages.length} pages`}. Ask for a lower page.`);
  if (pages.length === 1) return head + body;
  return `${head}${body}\n(Page ${page} of ${pages.length}.${page < pages.length ? ` Next: ${next(page + 1)}` : ""})`;
}

function split(text: string, size: number): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > size) {
    const space = rest.lastIndexOf(" ", size);
    const end = space > size / 2 ? space : size;
    parts.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  return [...parts, rest];
}

const call = (tool: string, args: Record<string, string | number>) => `${tool} ${JSON.stringify(args)}`;

// ---------- Words ----------

/** Plan text is written by many hands. On one line it cannot pass for a heading of ours. */
const oneLine = (text: string) => text.replace(/\s{2,}|[^\S ]/g, " ").trim();
const bullet = (text: string) => `- ${oneLine(text)}`;
const textItem = (text: string): Line[] => {
  const full = oneLine(text);
  return full ? [{ full, short: (max) => clip(full, max) }] : [];
};
const sentence = (text: string) => (/([.!?]|\(cut\))$/.test(oneLine(text)) ? oneLine(text) : `${oneLine(text)}.`);

function clip(text: string, max: number, rest = "cut"): string {
  const line = text.replace(/\s*\n\s*/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - rest.length - 6).trimEnd()}... (${rest})`;
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const day = (iso: string) => iso.slice(0, 10);
const kindWord = (kind: Problem["kind"]) => (kind === "contradicts" ? "contradicts" : "look into");
const effectWords = (wire: Wire) => `${wire.from} ${wire.effect.replace("_", " ")} ${wire.to}, "${wire.label}"`;
const isOff = (item: { status: Status }) => item.status !== "active";
const minutesLeft = (claim: Claim, now: Date) => Math.max(0, Math.ceil((Date.parse(claim.until) - now.getTime()) / 60_000));
const shipFirst = (systems: System[]) => [...systems.filter((s) => s.when === "ship"), ...systems.filter((s) => s.when === "later")];

interface Off { status: Status; statusNote?: { at: string; reason: string } }

function statusWords(item: Off, reason = item.statusNote?.reason): string {
  const what = item.status === "removed" ? "removed on purpose" : "on hold";
  return item.statusNote ? `${what} since ${day(item.statusNote.at)}, ${reason}` : what;
}

function buildWord(item: Trackable): string {
  if (item.build === "not_made") return "not made";
  if (item.build === "connected") return item.stale ? `connected, ${item.stale.file} changed on ${day(item.stale.at)}, after its test` : "connected";
  if (item.proof?.kind === "studio") return "checked in Studio";
  return item.proof?.kind === "human" ? "approved by a person" : "tested";
}

function filesWords(item: Trackable, most: number): string {
  if (item.files.length === 0) return "";
  const more = item.files.length > most ? ` and ${item.files.length - most} more` : "";
  return ` [files: ${item.files.slice(0, most).join(", ")}${more}]`;
}

function problemLine(problem: Problem): Line {
  const about = problem.about.map(refWords).join(", ");
  return line((detail, title) => `#${problem.no} ${kindWord(problem.kind)}: ${sentence(title)} ${detail} (${about})`, problem.detail, problem.title);
}

function problemsAbout(problems: Problem[], matches: (ref: RuleRef) => boolean): Problem[] {
  return problems.filter((p) => p.status === "open" && p.about.some(matches));
}

function liveParts(plan: Plan): Trackable[] {
  return [
    ...plan.systems.flatMap((s) => s.rules.filter((r) => !offLimits(plan, { kind: "rule", system: s.id, rule: r.id }))),
    ...plan.wires.filter((w) => !offLimits(plan, { kind: "wire", wire: w.id })),
  ];
}
