import { applyChanges, readReplaced, validateChanges } from "../../core/changes";
import type { CreateView, PanelContext, Route } from "../../shared/protocol";
import { SuperWireError, type Change, type Id, type ItemRef, type Plan, type RuleRef, type Submission } from "../../shared/types";
import {
  ago, buildText, capital, count, effectText, findItem, findRule, findSystem, itemName, listOf, madeText, nextStop, offText, problemsAbout,
  problemSubtitle, shortDate, statusText, systemName, systemRoute, whenText, who, wireSentence,
} from "../text";
import {
  addStyles, button, buttons, card, cell, checkItem, dialog, el, field, group, icon, liveView, mark, menu, messageOf, notice, panel, problemLink, reasonDialog, row,
  section, sheet, switchRow, table, toast, type Child,
} from "../ui";
import { answers, offLimitsRef, offLimitsRows, partText, SECTION_PARTS, sentences, SYSTEM_PARTS, systemsOf, WIRE_PARTS, type Parts } from "./changeText";
import css from "./submission.css";

type Report = Extract<Change, { type: "report_build" }>;

/** What the person has ticked so far. Kept outside the screen so a visit to another page does not lose it. */
interface Ticks { looked: Set<number>; working: Set<number> }
const ticked = new Map<Id, Ticks>();

addStyles(css);

/** Work or an edit from an agent: who sent it, the proof, and each change as it is now and after approval. */
export const createSubmission: CreateView = (ctx) => {
  const here = ctx.route();
  const id: Id = here.at === "submission" ? here.submission : "";
  let failure: string | null = null;

  const moveOn = (): void => {
    const { plan } = ctx.state(), now = ctx.route();
    // The person may have gone somewhere else while this was being saved.
    if (plan && now.at === "submission" && now.submission === id) ctx.go(nextStop(plan, here));
  };

  const view = liveView(ctx, () => {
    const { plan } = ctx.state();
    const submission = plan?.submissions.find((s) => s.id === id && s.status === "waiting");
    if (!plan || !submission) return null;
    const { after, clashes } = tryOut(plan, submission);
    const by = who(submission.by), foot = next(ctx, plan, here), actions = openSystem(ctx, plan, submission);

    if (clashes.size > 0) {
      return [
        panel({ back: ctx, title: submission.title, subtitle: `From ${by}, ${ago(submission.at)}`, foot },
          notice("triangle-alert", "This can't be approved anymore", `${whyNot(clashes)} Your plan is unchanged.`),
          el("div", { class: "stack-s" },
            button(`Send it back to ${by}`, () => void sendBack(submission, clashes), { kind: "primary", wide: true }),
            hint(`${by} can read your plan as it is now and send a new version.`)),
          group("In the way", offLimitsRows(ctx, plan, [...clashes.values()].flatMap(({ block }) => block ?? [])))),
        clashSheet(plan, after, submission, clashes, actions),
      ];
    }

    const changes = count(submission.changes.length, "change");
    const working = seenWorking(submission);
    const sent = submission.kind === "report" ? `${by} sent this ${ago(submission.at)}.` : `${by} suggested this ${ago(submission.at)}.`;
    return [
      panel({ back: ctx, title: submission.title, foot, subtitle: `${sent} ${onlyWriting(submission) ? "Your document stays the same until you approve, and none of your rules change." : "Your plan stays the same until you approve."}` },
        proof(plan, submission),
        lookAt(plan, submission, () => view.redraw()),
        failure !== null && notice("circle-alert", "Nothing was approved", failure),
        el("div", { class: "stack-s" },
          buttons(button("Reject", () => void reject(submission)), button(`Approve ${changes}`, () => approve(submission, after), { kind: "primary" })),
          submission.kind !== "report" && !onlyWriting(submission) && hint("This changes the plan, not the game itself."))),
      sheet({ title: `${changes} to ${target(after, submission)}`, actions },
        table({ label: "Changes", columns: [onlyWriting(submission) ? "Section" : "What", "Now", "After you approve"], widths: "minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1.3fr)" },
          submission.changes.map((c, i) => {
            const line = describe(plan, after, submission, c, working.has(i));
            return [[line.what, ruleProblems(ctx, plan, c)], line.now, line.after];
          }))),
    ];
  });
  return view;

  async function approve(submission: Submission, after: Plan): Promise<void> {
    const seen = [...seenWorking(submission)].map((i) => targetOf(submission.changes[i] as Report));
    failure = null;
    try {
      await ctx.act({ do: "approve", submission: id });
    } catch (error) {
      failure = messageOf(error);
      return view.redraw();
    }
    // Approving a report sets its own proof, so what the person saw is saved after it. An approval that finds a file
    // edited since the report drops that proof, and then the person has not seen the version there is now.
    const current = seen.filter((item) => isProven(ctx.state().plan, item));
    const saved = await Promise.allSettled(current.map((item) => ctx.act({ do: "confirm", item, kind: "studio", note: `Looked at: ${listOf(submission.lookAt)}` })));
    ticked.delete(id);
    toast(`Approved ${count(submission.changes.length, "change")}`);
    if (current.length < seen.length) {
      toast(`${listOf(seen.filter((item) => !current.includes(item)).map((item) => `"${itemName(ctx.state().plan ?? after, item)}"`))} changed after it was tested, so your check was not saved. Look at it again.`, { kind: "error" });
    }
    if (saved.some((s) => s.status === "rejected")) toast("Your check in Studio was not saved. Open the system and mark the rule there.", { kind: "error" });
    moveOn();
  }

  async function reject(submission: Submission): Promise<void> {
    const by = who(submission.by);
    const done = await reasonDialog({
      title: `Reject "${submission.title}"?`,
      text: submission.kind === "report"
        ? `Nothing is added to your plan. What ${by} built stays in the game until ${by} changes it.`
        : `Your plan stays as it is. ${by} reads your reason before trying again.`,
      label: `What should ${by} know?`, confirm: `Reject ${count(submission.changes.length, "change")}`,
      run: (reason) => ctx.act({ do: "reject", submission: id, reason }),
    });
    if (!done) return;
    ticked.delete(id);
    toast(`Rejected. ${by} will read why.`);
    moveOn();
  }

  /** The same as rejecting, with the reason already written because the person did nothing wrong. */
  async function sendBack(submission: Submission, clashes: Map<number, Clash>): Promise<void> {
    const by = who(submission.by);
    const reason = field({
      label: `What ${by} will read`, multiline: true,
      value: `The plan changed after you sent this. ${[...new Set([...clashes.values()].map((c) => c.tell))].join(" ")} Read the plan again, then send a version that fits.`,
    });
    const done = await dialog({
      title: `Send it back to ${by}?`, text: "Your plan stays as it is.", content: reason.element, confirm: "Send it back",
      run: () => {
        if (reason.value()) return ctx.act({ do: "reject", submission: id, reason: reason.value() });
        reason.setError(`Write a short reason first. ${by} will read it.`);
        reason.input.focus();
        return false;
      },
    });
    if (!done) return;
    ticked.delete(id);
    toast(`Sent back to ${by}`);
    moveOn();
  }
};

type Writing = Extract<Change, { type: "add_section" | "edit_section" }>;
const isWriting = (c: Change): c is Writing => c.type === "add_section" || c.type === "edit_section";
/** Only words for the game document, so nothing about how the game works changes. */
const onlyWriting = (submission: Submission): boolean => submission.changes.every(isWriting);

const hint = (text: string): HTMLElement => el("p", { class: "small muted indent" }, text);

// ---------- The left panel ----------

const isReport = (c: Change): c is Report => c.type === "report_build";
const targetOf = ({ target }: Report): ItemRef => ("wire" in target ? { kind: "wire", wire: target.wire } : { kind: "rule", ...target });

/** The changes that say something was made, by their place in the submission. */
const builtIn = (submission: Submission): [number, Report][] =>
  submission.changes.flatMap((c, i): [number, Report][] => (isReport(c) && c.build !== "not_made" ? [[i, c]] : []));

const isTested = ([, c]: [number, Report]): boolean => c.testPassed !== undefined;

const isProven = (plan: Plan | null, ref: ItemRef): boolean => {
  const item = plan && findItem(plan, ref);
  return !!item && "build" in item && item.build === "proven";
};

/** What was tested, as the agent tells it. SuperWire never runs a test itself. */
function proof(plan: Plan, submission: Submission): HTMLElement | null {
  const built = builtIn(submission), by = who(submission.by);
  if (built.length === 0) return null;
  return section("Proof that it works", card(built.map(([, c]) => {
    const name = itemName(plan, targetOf(c)), test = c.testPassed;
    const title = test ? "Test passed" : "Not tested yet";
    const detail = test ? `${sentences(test.note)} Reported by ${by}, ${ago(test.at)}`.trim() : `${by} made it but reported no test`;
    // One thing needs no name here, because the table next to it only has that one.
    return built.length === 1 ? checkItem(!!test, title, detail) : checkItem(!!test, name, `${title}. ${detail}`);
  })));
}

function lookAt(plan: Plan, submission: Submission, redraw: () => void): Child {
  const { lookAt: things, id } = submission;
  if (things.length === 0) return null;
  const ticks = ticked.get(id) ?? { looked: new Set(), working: new Set() };
  ticked.set(id, ticks);
  const flip = (set: Set<number>, i: number) => (): void => {
    if (!set.delete(i)) set.add(i);
    redraw();
  };
  const built = builtIn(submission), tested = built.filter(isTested), untested = built.filter((b) => !isTested(b)), all = ticks.looked.size === things.length;
  return [
    section("Look at this in Studio",
      card(things.map((what, i) => {
        const done = ticks.looked.has(i);
        const tick = button(done ? "Undo" : "I checked it", flip(ticks.looked, i), { small: true, key: `look ${i}` });
        tick.setAttribute("aria-label", `${done ? "Undo" : "I checked it"}: ${what}`);
        return checkItem(done, capital(what), undefined, tick);
      })),
      !all ? hint(`A test can't judge ${things.length === 1 ? "this" : "these"}, only you can.`)
        : untested.length > 0 ? hint(`${tested.length > 0 ? "Some of this was" : "This was"} not tested, so SuperWire can't tell if it changes before you approve. After you approve, choose "I checked it in Studio" on the page of ${listOf(systemsOf(plan, untested.map(([, c]) => c)).map((s) => systemName(plan, s)))}.`)
        : built.length === 1 && hint("It will say Checked in Studio once you approve.")),
    // Nothing says which thing to look at belongs to which rule, so the person says what they saw.
    all && built.length > 1 && tested.length > 0 && section("What did you see working?",
      el("div", { class: "stack-s" }, tested.map(([i, c]) => switchRow({
        title: itemName(plan, targetOf(c)), on: ticks.working.has(i), onChange: flip(ticks.working, i),
      }))),
      hint("These will say Checked in Studio once you approve.")),
  ];
}

/**
 * The reports that become "Checked in Studio", by their place in the submission. Only tested ones: their files are
 * compared with the moment they were reported, so approval shows whether they are still what the person looked at.
 */
function seenWorking(submission: Submission): Set<number> {
  const ticks = ticked.get(submission.id), built = builtIn(submission);
  if (!ticks || submission.lookAt.length === 0 || ticks.looked.size < submission.lookAt.length) return new Set();
  return built.length === 1 ? new Set(built.filter(isTested).map(([i]) => i)) : ticks.working;
}

/** The way from here to the systems this is about: straight there, or through a menu when there are several. */
function openSystem(ctx: PanelContext, plan: Plan, submission: Submission): Child {
  if (onlyWriting(submission)) {
    const written = submission.changes.find((c) => c.type === "edit_section");
    return plan.sections.length > 0 && el("div", { class: "to-system" },
      button("Open the document", () => ctx.go({ at: "document", ...(written ? { section: written.section } : {}) }), { kind: "link", icon: "book-open" }));
  }
  const systems = systemsOf(plan, submission.changes).map((id) => findSystem(plan, id)).filter((s) => s !== undefined);
  const open = (id: Id) => (): void => ctx.go(systemRoute(plan, id));
  const [first] = systems;
  if (!first) return null;
  if (systems.length === 1) return el("div", { class: "to-system" }, button(`Open ${first.name}`, open(first.id), { kind: "link", icon: first.icon ?? "box" }));
  const several: HTMLButtonElement = button("Open a system", () => menu(several, systems.map((s) => ({ label: s.name, icon: s.icon ?? "box", detail: madeText(s), onPick: open(s.id) }))), { kind: "link" });
  return el("div", { class: "to-system" }, several);
}

function next(ctx: PanelContext, plan: Plan, here: Route): HTMLElement | null {
  const route = nextStop(plan, here);
  if (route.at === "problem") {
    const problem = plan.problems.find((p) => p.id === route.problem);
    return problem ? group("Next", [row({ lead: mark(problem.kind, problem.no), title: problem.title, detail: problemSubtitle(plan, problem), onOpen: () => ctx.go(route) })]) : null;
  }
  const waiting = route.at === "submission" && plan.submissions.find((s) => s.id === route.submission);
  return waiting ? group("Next", [row({
    lead: waiting.kind === "report" ? "hammer" : "pencil", title: waiting.title, detail: `${count(waiting.changes.length, "change")}, ${ago(waiting.at)}`, onOpen: () => ctx.go(route),
  })]) : null;
}

// ---------- What a change is about ----------

/** "Pets", "Coins and Quests", "5 systems" or "the whole game". */
function target(plan: Plan, submission: Submission): string {
  if (onlyWriting(submission)) return "your document";
  const systems = systemsOf(plan, submission.changes);
  if (systems.length === 0) return "the whole game";
  return systems.length > 3 ? `${systems.length} systems` : listOf(systems.map((id) => systemName(plan, id)));
}

/** Open problems about the rule a change edits or reports on, since they may change the answer. */
function ruleProblems(ctx: PanelContext, plan: Plan, c: Change): Child {
  const ref: RuleRef | null = c.type === "edit_rule" ? c : isReport(c) && "rule" in c.target ? c.target : null;
  return ref && problemsAbout(plan, { system: ref.system, rule: ref.rule! }).map((p) => problemLink(ctx, p));
}

// ---------- One line of the table ----------

interface Line { what: Child; now: Child; after: Child }

const strong = (...text: Child[]): HTMLElement => el("div", { class: "strong prose" }, text);
const quiet = (text: string): HTMLElement => el("div", { class: "muted prose" }, text);

/** What a change is about, how it is now, and how it will be. after is the plan with the changes in it. */
function describe(plan: Plan, after: Plan, submission: Submission, c: Change, working = false): Line {
  const several = systemsOf(after, submission.changes).length > 1;
  const by = who(submission.by);
  // With one system, the title above the table already names it.
  const inSystem = (id: Id): string => (several ? systemName(after, id) : "");
  const line = (what: string, about: string, now: string, ...next: Child[]): Line => ({ what: cell(what, about), now: quiet(now), after: next });
  switch (c.type) {
    case "add_system": return line("New system", "", "Not in the plan", cell(c.name, sentences(c.summary, c.why)), quiet(`When: ${whenText[c.when]}`));
    case "edit_system": return edited("Changed details", systemName(plan, c.system), c, plan, SYSTEM_PARTS);
    case "add_rule": return line("New rule", inSystem(c.system), "No rule", strong(c.text));
    case "edit_rule": {
      const was = findRule(plan, c)?.text ?? "";
      return line("Changed rule", inSystem(c.system), was, strong(changed(was, c.text)));
    }
    case "add_idea": return line("Idea for later", inSystem(c.system), "Not in the plan", strong(c.text));
    case "add_wire": return line("New connection", "", "Not connected", cell(wireSentence(after, c), sentences(effectText[c.effect], c.detail)));
    case "edit_wire": return edited("Changed connection", itemName(plan, { kind: "wire", wire: c.wire }), c, plan, WIRE_PARTS);
    case "add_lesson": {
      const rule = c.appliesTo === "game" ? undefined : findRule(after, c.appliesTo)?.text;
      const about = c.appliesTo === "game" ? "For the whole game" : rule ? `About: ${rule}` : inSystem(c.appliesTo.system);
      return line(`What ${by} learned`, about, "Nothing yet", cell(c.instead, sentences(c.failed, c.why)));
    }
    case "add_game_rule": return line("New rule for the whole game", "", "No rule", strong(c.text));
    case "add_problem": return line(c.kind === "contradicts" ? "Contradiction to settle" : "Question to settle", listOf([...new Set(c.about.map((a) => systemName(after, a.system)))]), "Not raised",
      el("div", { class: "with-mark" }, mark(c.kind), cell(c.title, [c.detail, answers(after, c.options ?? [])])));
    case "add_walkthrough": return line("New walkthrough", "", "Not in the plan", strong(c.name),
      el("ol", { class: "steps" }, c.steps.map((s) => el("li", null, `${systemName(after, s.system)}: ${s.what}`))));
    case "set_handoff": return line("Note for the next agent", inSystem(c.system), findSystem(plan, c.system)?.handoff?.text ?? "No note yet", strong(c.text));
    case "add_section": case "edit_section": return written(plan, after, c);
    case "report_build": return reported(plan, after, submission, c, inSystem, working);
  }
}

/** Words for the document, read as the person will read them and not as Markdown. */
function written(plan: Plan, after: Plan, c: Writing): Line {
  const old = c.type === "edit_section" ? plan.sections.find((s) => s.id === c.section) : undefined;
  const next = after.sections.find((s) => s.id === (c.type === "edit_section" ? c.section : c.id));
  if (c.type === "add_section") {
    const system = c.system === undefined ? undefined : findSystem(after, c.system);
    const rules = system?.rules.filter((rule) => rule.status === "active").length ?? 0;
    return {
      what: cell(c.title, "New section"), now: quiet("Nothing written yet"),
      after: el("div", { class: "written" }, el("div", { class: "prose" }, partText("text", next?.text ?? c.text)),
        rules > 0 && el("div", { class: "written-rules small muted" }, icon(system?.icon ?? "box", "small"), `Followed by its ${count(rules, "rule")} from your plan`),
        c.below && el("div", { class: "prose" }, partText("below", next?.below ?? c.below))),
    };
  }
  const given = SECTION_PARTS.filter(([key]) => c[key as keyof typeof c] !== undefined);
  const value = (section: typeof old, key: string): string => section?.[key as "title"] ?? "";
  const differs = given.filter(([key]) => value(old, key) !== value(next, key));
  const shown = differs.length > 0 ? differs : given;
  const label = (part: Parts[number]): Child => shown.length > 1 && el("div", { class: "small muted" }, part[1]);
  const [only] = shown, was = only ? value(old, only[0]) : "", is = only ? value(next, only[0]) : "";
  const added = shown.length === 1 && was !== "" && is.startsWith(was) ? partText("text", is.slice(was.length)).split(/[.!?](?:\s|$)/).filter((words) => words.trim()).length : 0;
  return {
    what: cell(old?.title ?? c.title ?? "A section", added > 0 ? `${count(added, "sentence")} added` : shown.length === 1 && only?.[0] === "title" ? "New title" : "Changed writing"),
    now: el("div", { class: "parts" }, shown.map((part) => el("div", null, label(part), quiet(value(old, part[0]) === "" ? (part[0] === "below" ? "Nothing under its rules yet" : "Nothing written yet") : partText(part[0], value(old, part[0])))))),
    after: el("div", { class: "parts" }, shown.map((part) => el("div", null, label(part),
      el("div", { class: "prose muted written" }, value(next, part[0]) === "" ? "Nothing" : changed(partText(part[0], value(old, part[0])), partText(part[0], value(next, part[0]))))))),
  };
}

function reported(plan: Plan, after: Plan, submission: Submission, c: Report, inSystem: (id: Id) => string, working: boolean): Line {
  const ref = targetOf(c), item = findItem(plan, ref), made = findItem(after, ref);
  const state = (of: typeof item, muted: boolean): Child => {
    if (!of || !("build" in of)) return quiet("Not in the plan");
    const { label, detail } = buildText(of);
    return cell(label, detail, { muted });
  };
  const seen = made && "build" in made && working ? { ...made, build: "proven" as const, proof: { kind: "studio" as const, by: "human", at: new Date().toISOString() } } : made;
  // The words the agent built from, which can differ from the plan by now.
  const read = ref.kind === "rule" ? submission.replaces[`${ref.system}/${ref.rule}.text`] : undefined;
  const name = read ?? (item ? itemName(plan, ref) : `Something ${who(submission.by)} made`);
  return { what: cell(name, ref.kind === "rule" ? inSystem(ref.system) : "Connection"), now: state(item, true), after: state(seen, false) };
}

/** Parts that are picked and not written, so no single words in them can differ. */
const CHOICES = new Set(["when", "icon", "effect"]);

/** An edit of a system or connection, which can change several parts at once. */
function edited(what: string, about: string, c: Change, plan: Plan, parts: Parts): Line {
  const was = readReplaced(plan, [c]), next = c as unknown as Record<string, string | undefined>;
  const old = (key: string): string => Object.entries(was).find(([k]) => k.endsWith(`.${key}`))?.[1] ?? "";
  const given = parts.filter(([key]) => next[key] !== undefined);
  const differs = given.filter(([key]) => next[key] !== old(key));
  const shown = differs.length > 0 ? differs : given;
  const column = (draw: (part: Parts[number]) => Child): HTMLElement =>
    el("div", { class: "parts" }, shown.map((part) => el("div", null, el("div", { class: "small muted" }, part[1]), draw(part))));
  const value = (key: string, text: string): Child =>
    key === "icon" && text !== "" ? [icon(text), el("span", { class: "visually-hidden" }, text)] : partText(key, text);
  return {
    what: cell(what, about),
    now: column(([key]) => el("div", { class: "muted prose" }, value(key, old(key)))),
    after: column(([key]) => strong(CHOICES.has(key) || !next[key] ? value(key, next[key] ?? "") : changed(old(key), next[key]))),
  };
}

/** The new text, with the words that differ from the old text standing out. */
function changed(was: string, next: string): Child {
  const a = was.split(/(\s+)/), b = next.split(/(\s+)/);
  let start = 0, end = 0;
  while (start < Math.min(a.length, b.length) && a[start] === b[start]) start++;
  while (end < Math.min(a.length, b.length) - start && a.at(-1 - end) === b.at(-1 - end)) end++;
  const middle = b.slice(start, b.length - end).join("");
  // Mostly new text, or only words taken out: nothing in it is worth pointing at.
  if (middle.trim() === "" || middle.length > next.length * 0.7) return next;
  const [, before = "", words = "", rest = ""] = /^(\s*)(.*?)(\s*)$/s.exec(middle) ?? [];
  return [b.slice(0, start).join("") + before, el("span", { class: "changed" }, words), rest + b.slice(b.length - end).join("")];
}

// ---------- When the plan has moved on ----------

/** Why one change can no longer be made. */
interface Clash {
  /** What the agent went by, and what the plan says now. */
  was: Child;
  now: Child;
  /** For the person, and for the agent. */
  why: string;
  tell: string;
  /** What is on hold or removed. */
  block?: ItemRef;
}

/** Makes the changes in a copy of the plan, one by one, and finds those that no longer fit. */
function tryOut(plan: Plan, submission: Submission): { after: Plan; clashes: Map<number, Clash> } {
  const after = structuredClone({ ...plan, submissions: [], notes: [], layout: {} });
  const clashes = new Map<number, Clash>();
  submission.changes.forEach((c, i) => {
    const clash = textClash(plan, submission, c) ?? ruleClash(after, c);
    if (clash) clashes.set(i, clash);
    else applyChanges(after, [c], { by: submission.by, at: submission.at });
  });
  return { after, clashes };
}

/** The text a change builds on is not what the agent read. Approving would be refused for this. */
function textClash(plan: Plan, submission: Submission, c: Change): Clash | null {
  const was = submission.replaces;
  const now = readReplaced(plan, [c]);
  const keys = Object.keys(now).filter((key) => was[key] !== undefined && was[key] !== now[key]);
  if (keys.length === 0) return null;
  const name = c.type === "edit_wire" ? `The connection "${itemName(plan, { kind: "wire", wire: c.wire })}"`
    : c.type === "edit_section" ? `"${plan.sections.find((s) => s.id === c.section)?.title}" in the document`
    : c.type === "edit_system" ? systemName(plan, c.system) : `A rule of ${systemName(plan, systemsOf(plan, [c])[0] ?? "")}`;
  const parts = c.type === "edit_wire" ? WIRE_PARTS : c.type === "edit_section" ? SECTION_PARTS : SYSTEM_PARTS;
  const text = (key: string, value: string): string => partText(parts.find(([part]) => key.endsWith(`.${part}`))?.[0] ?? "", value);
  return {
    was: keys.map((key) => quiet(text(key, was[key] ?? ""))),
    now: keys.map((key) => strong(changed(text(key, was[key] ?? ""), text(key, now[key] ?? "")))),
    why: `${name} changed after ${who(submission.by)} sent this.`,
    tell: `${name} now says: ${keys.map((key) => `"${text(key, now[key] ?? "")}"`).join(", ")}.`,
  };
}

/** The plan no longer allows this change, such as when its system was put on hold. */
function ruleClash(plan: Plan, c: Change): Clash | null {
  try {
    validateChanges(plan, [c], "agent");
    return null;
  } catch (error) {
    const code = error instanceof SuperWireError ? error.code : "invalid";
    if (code === "off_limits") return offLimitsClash(plan, c);
    const [was, now] = code === "exists" ? ["Not in the plan", "Already in your plan"] : code === "not_found" ? ["In the plan", "No longer in your plan"] : ["It fitted the plan", "It no longer fits"];
    const why = code === "exists" ? "Something like this was added to your plan already." : code === "not_found" ? "It builds on something that is no longer in your plan." : "Your plan changed after this was sent.";
    return { was: quiet(was), now: strong(now), why, tell: why.replace("your plan", "the plan").replace("Your plan", "The plan") };
  }
}

function offLimitsClash(plan: Plan, c: Change): Clash {
  const ref = offLimitsRef(plan, c);
  const item = ref && findItem(plan, ref);
  if (!ref || !item || item.status === "active") {
    const why = "This brings back something you put on hold or removed.";
    return { was: quiet("Not in the plan"), now: cell("Off limits", "You put this on hold or removed it"), why, tell: "This brings back something that is on hold or removed." };
  }
  const own = itemName(plan, ref), isSystem = ref.kind === "system", name = isSystem ? own : `"${own}"`;
  const state = item.status === "removed" ? "was removed on purpose" : "is on hold", reason = item.statusNote?.reason;
  return {
    was: quiet(item.status === "removed" ? statusText.active : "Not on hold"),
    // The first column already names the rule, but not a system that takes all its rules with it.
    now: isSystem ? cell(`${name} ${state}`, sentences(item.statusNote && shortDate(item.statusNote.at), reason)) : cell(offText(item), reason),
    why: `${name} ${state}. To allow this, reopen it first.`, tell: `${name} ${state}.${reason ? ` Reason: ${sentences(reason)}` : ""}`, block: ref,
  };
}

function whyNot(clashes: Map<number, Clash>): string {
  const reasons = [...new Set([...clashes.values()].map((c) => c.why))];
  return reasons.length <= 2 ? reasons.join(" ") : "Several things in your plan changed after this was sent.";
}

function clashSheet(plan: Plan, after: Plan, submission: Submission, clashes: Map<number, Clash>, actions: Child): HTMLElement {
  const by = who(submission.by), total = submission.changes.length;
  const title = total === 1 ? "This change no longer fits" : `${clashes.size} of ${total} changes no longer ${clashes.size === 1 ? "fits" : "fit"}`;
  const order = submission.changes.map((c, i) => ({ c, clash: clashes.get(i) })).sort((a, b) => Number(!a.clash) - Number(!b.clash));
  return sheet({ title, actions }, table({ label: title, columns: ["What", `What ${by} sent`, `When ${by} read it`, "Your plan now"] }, order.map(({ c, clash }) => {
    const line = describe(plan, after, submission, c);
    // The copy of the plan never got this report, so say what it would have become.
    const sent = clash && isReport(c) ? strong(c.build === "not_made" ? "Not made" : c.testPassed ? "Made and tested" : "Made") : line.after;
    return [line.what, sent, clash ? clash.was : line.now, clash ? clash.now : quiet("Still fits")];
  })));
}
