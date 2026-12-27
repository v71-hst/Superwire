import type { CreateView, PanelContext } from "../../shared/protocol";
import type { Id, ItemRef, Lesson, Plan, Problem, Rule, RuleRef, Submission, System, Trackable, Wire } from "../../shared/types";
import { slug } from "../../core/changes";
import { systemIcons } from "../../shared/systemIcons";
import { ago, buildText, capital, count, findRule, findSystem, listOf, madeText, markOf, markText, offText, problemsAbout, problemSubtitle, sectionAbout, shortDate, statusText, submissionsAbout, systemName, systemRoute, waitingReport, waitingSubmissions, whenText, who, wireSentence } from "../text";
import { addStyles, buildState, button, callout, cell, dialog, el, emptyState, field, group, iconButton, icon, liveView, mark, menu, panel, problemLink, reasonDialog, row, section, selectField, sheet, table, toast, type Child, type MenuItem } from "../ui";
import { lessonItem, lessonList, lessonText } from "./lessons";
import { focusOn, markKey, openMarkMenu, short } from "./markMenu";
import { askToEditWire } from "./wireDialogs";
import css from "./system.css";

addStyles(css);

const COLUMNS = ["", "How it should work", "Is it made?", "What we learned", "More"];
const WIDTHS = "32px minmax(0, 1.3fr) minmax(0, 1fr) minmax(0, 1.25fr) 32px";

/** What one drawing of the screen needs everywhere. */
interface Here {
  ctx: PanelContext;
  plan: Plan;
  system: System;
  /** Rules whose linked files are showing. */
  files: Set<Id>;
  redraw(): void;
}

/** One system: what it is on the left, every rule with its state and lessons on the right. */
export const createSystem: CreateView = (ctx) => {
  const route = ctx.route();
  const id: Id = route.at === "system" ? route.system : "";
  const files = new Set<Id>();
  const view = liveView(ctx, () => {
    const { plan } = ctx.state();
    const system = plan && findSystem(plan, id);
    if (!plan || !system) return null;
    const here: Here = { ctx, plan, system, files, redraw: () => view.redraw() };
    return [about(here), rules(here)];
  });
  return view;
};

// ---------- The panel on the left ----------

function about(here: Here): HTMLElement {
  const { ctx, plan, system } = here;
  const more = iconButton("ellipsis", `More for ${short(system.name, 40)}`, () => systemMenu(here, more), { key: "more for system" });
  const off = system.status !== "active";
  const wires = wiresOf(plan, system.id).filter((w) => w.status === "active");
  return panel({ back: ctx, actions: more, title: system.name, subtitle: !off && madeText(system) },
    off && callout(system.status === "on_hold" ? "pause" : "ban", offText(system), system.statusNote?.reason,
      button("See more or reopen", () => ctx.go(systemRoute(plan, system.id)), { small: true })),
    el("div", { class: "indent stack-s" },
      system.summary && el("p", { class: "prose" }, system.summary),
      system.why && el("p", { class: "prose muted" }, system.why),
      off ? null : workingOnIt(ctx, system)),
    group("Needs you", [
      ...problemsAbout(plan, { system: system.id }).map((p) =>
        row({ lead: mark(p.kind, p.no), title: short(p.title, 100), detail: problemSubtitle(plan, p), key: `problem ${p.id}`, onOpen: () => ctx.go({ at: "problem", problem: p.id }) })),
      ...submissionsAbout(plan, system.id).map((s) =>
        row({ lead: "inbox", title: short(s.title, 100), detail: `Waiting for your OK, ${ago(s.at)}`, key: `submission ${s.id}`, onOpen: () => ctx.go({ at: "submission", submission: s.id }) })),
    ]),
    wires.length > 0 && el("div", { class: "system-connections" }, group("Connected to", wires.map((w) => connection(here, w)))),
    documentRow(here),
    ideas(here));
}

/** The way to what is written about this system. Only there once a document exists, so it never asks for more work. */
function documentRow({ ctx, plan, system }: Here): HTMLElement | null {
  const written = sectionAbout(plan, system.id);
  return written ? el("div", { class: "group-rows" }, row({
    lead: "book-open", title: `Read about ${short(system.name, 40)}`, detail: "In your game document", key: "document", onOpen: () => ctx.go({ at: "document", section: written.id }),
  })) : null;
}

function workingOnIt(ctx: PanelContext, system: System): HTMLElement[] {
  return ctx.state().claims.filter((c) => c.system === system.id && new Date(c.until).getTime() > Date.now())
    .map((c) => el("p", { class: "system-working small" }, icon("hammer", "small"), `${who(c.agent)} is working on this now`));
}

const wiresOf = (plan: Plan, system: Id): Wire[] => plan.wires.filter((w) => w.from === system || w.to === system);

/** The row opens the other system. The menu beside it is about the connection itself. */
function connection(here: Here, wire: Wire): HTMLElement {
  const { ctx, plan, system } = here;
  const otherId = wire.from === system.id ? wire.to : wire.from;
  const other = findSystem(plan, otherId);
  const item: ItemRef = { kind: "wire", wire: wire.id };
  const words = wireSentence(plan, wire);
  const key = `more for wire ${wire.id}`;
  const waiting = waitingReport(plan, item);
  // Only what stands out. How far the connection itself is made is at the bottom of its menu.
  const news = other && other.status !== "active" ? offText(other) : waiting && "Waiting for your OK";
  const more = iconButton("ellipsis", `More for "${short(words)}"`, () => menu(more, [
    ...(waiting ? [{ label: "See what was made", icon: "inbox", onPick: () => ctx.go({ at: "submission", submission: waiting.id }) }] : []),
    { label: "Edit the connection", icon: "pencil", onPick: () => void askToEditWire(ctx, wire).then(() => focusOn(key)) },
    ...confirmItems(here, item, wire),
    ...offItems(here, item, words, key),
  ], `Is it made? ${buildText(wire).label}. ${wire.detail ?? ""}`.trim()), { key });
  return el("div", { class: "system-connection" },
    row({
      lead: other?.icon ?? "box", title: systemName(plan, otherId), detail: [words, news && [el("br"), news]], key: `wire ${wire.id}`,
      dim: other?.status === "on_hold", strike: other?.status === "removed", onOpen: () => ctx.go(systemRoute(plan, otherId)),
    }), more);
}

function systemMenu(here: Here, anchor: HTMLElement): void {
  const { ctx, plan, system } = here;
  menu(anchor, [
    { label: "Edit name, description and icon", icon: "pencil", onPick: () => void editSystem(here) },
    ...(system.status === "active"
      ? offItems(here, { kind: "system", system: system.id }, system.name, "more for system")
      : [{ label: "Reopen", icon: "lock-open", more: true, onPick: () => ctx.go(systemRoute(plan, system.id)) }]),
  ]);
}

/** A drop-down of the map's icons, with the chosen one drawn beside it. */
function iconField(now: string): { element: HTMLElement; value(): string } {
  const picture = (name: string): SVGSVGElement => icon(name || "box");
  const shown = el("span", { class: "system-icon" }, picture(now));
  // A plan file edited by hand can name an icon that is not in the list.
  const names = [...new Set([...(now ? [now] : []), ...systemIcons])].sort();
  const choice = selectField({
    label: "Icon on the map", value: now, onChange: (name) => shown.replaceChildren(picture(name)),
    options: [{ value: "", label: "None chosen" }, ...names.map((name) => ({ value: name, label: capital(name.replaceAll("-", " ")) }))],
  });
  return { element: el("div", { class: "system-icon-field" }, shown, choice.element), value: choice.value };
}

async function editSystem({ ctx, system }: Here): Promise<void> {
  const name = field({ label: "Name", value: system.name });
  const summary = field({ label: "What it is", value: system.summary, multiline: true });
  const why = field({ label: "Why the game needs it", value: system.why, multiline: true });
  const when = selectField<System["when"]>({ label: "When to make it", value: system.when, options: [{ value: "ship", label: whenText.ship }, { value: "later", label: whenText.later }] });
  const picture = iconField(system.icon ?? "");
  await dialog({
    title: `Edit ${short(system.name)}`,
    content: [name.element, summary.element, why.element, when.element, picture.element],
    confirm: "Save",
    run: () => {
      if (!name.value()) return refuse(name, "Give it a name first.");
      const next = { name: name.value(), summary: summary.value(), why: why.value(), when: when.value(), icon: picture.value() };
      // Only what was changed, so it can't undo an edit that arrived while this was open.
      const changed = Object.fromEntries(Object.entries(next).filter(([part, text]) => text !== (system[part as keyof typeof next] ?? ""))) as Partial<typeof next>;
      return Object.keys(changed).length === 0 || ctx.act({ do: "edit", changes: [{ type: "edit_system", system: system.id, ...changed }] });
    },
  });
  focusOn("more for system");
}

// ---------- Ideas ----------

function ideas(here: Here): HTMLElement {
  const { ctx, system } = here;
  const add = button("Add an idea", () => void askForText({ title: "Add an idea", label: "What could it do later?", confirm: "Add the idea", focus: "Add an idea",
    save: (text) => ctx.act({ do: "edit", changes: [{ type: "add_idea", system: system.id, text }] }) }), { kind: "link", icon: "plus" });
  return section("Ideas for later",
    system.ideas.length > 0 && el("ul", { class: "system-ideas" }, system.ideas.map((idea) => {
      const more = iconButton("ellipsis", `More for "${short(idea)}"`, () => ideaMenu(here, more, idea), { key: `more for idea ${idea}` });
      return el("li", null, el("span", { class: "prose grow" }, idea), more);
    })),
    el("div", { class: "stack-s indent" }, add));
}

function ideaMenu(here: Here, anchor: HTMLElement, idea: string): void {
  const { ctx, system } = here;
  const add = (text: string) => ctx.act({ do: "edit", changes: [{ type: "add_idea", system: system.id, text }] });
  menu(anchor, [
    { label: "Make it a rule", detail: "It becomes part of the plan", icon: "arrow-up", onPick: async () => {
      await addRule(here, idea);
      await dropReplaced(here, idea);
      focusOn("Add an idea");
      toast("It is a rule now");
    } },
    { label: "Edit", icon: "pencil", onPick: () => void askForText({
      title: "Edit this idea", label: "What could it do later?", value: idea, confirm: "Save", focus: "Add an idea",
      save: async (text) => { await add(text); await dropReplaced(here, idea); },
    }) },
    { label: "Take it out", icon: "x", onPick: async () => {
      await dropIdea(here, idea);
      focusOn("Add an idea");
      toast("The idea is out of the plan", { action: { label: "Put it back", onClick: () => {
        add(idea).catch((error: Error) => toast(error.message, { kind: "error" }));
      } } });
    } },
  ]);
}

/** Ideas have no ids, so its place is looked up again in case the list changed since it was drawn. */
async function dropIdea({ ctx, system }: Here, idea: string): Promise<void> {
  const { plan } = ctx.state();
  const index = (plan && findSystem(plan, system.id))?.ideas.indexOf(idea) ?? -1;
  if (index >= 0) await ctx.act({ do: "dropIdea", system: system.id, index });
}

/** The new text is already saved here, so a failure is only told. Asking again would save it twice. */
async function dropReplaced(here: Here, idea: string): Promise<void> {
  await dropIdea(here, idea).catch(() => toast("The new text is saved, but the old idea is still in the list. Take it out from its menu.", { kind: "error" }));
}

// ---------- The rules on the right ----------

function rules(here: Here): HTMLElement {
  const { ctx, plan, system } = here;
  const active = system.rules.filter((r) => r.status === "active");
  const off = [
    ...system.rules.filter((r) => r.status !== "active").map((r) => ({ name: r.text, item: r as Trackable, ref: { kind: "rule", system: system.id, rule: r.id } as ItemRef })),
    ...wiresOf(plan, system.id).filter((w) => w.status !== "active").map((w) => ({ name: wireSentence(plan, w), item: w as Trackable, ref: { kind: "wire", wire: w.id } as ItemRef })),
  ];
  const { handoff } = system;
  const add = (label: string, kind: "link" | "primary") => button(label, () => void askForText({
    title: `Add a rule to ${short(system.name)}`, label: "How should it work?", hint: "One thing at a time, the way you would tell a player.",
    placeholder: "Such as: you can swap a pet at any time", confirm: "Add the rule", focus: "Add a rule", save: (text) => addRule(here, text),
  }), { kind, icon: "plus", key: "Add a rule" });
  const learned = plan.lessons.filter((l) => typeof l.appliesTo === "object" && l.appliesTo.system === system.id && !system.rules.some((r) => r.id === (l.appliesTo as RuleRef).rule));

  return sheet({ title: `Rules of ${system.name}`, hideTitle: true },
    el("div", { class: "system-rules" },
      active.length > 0
        ? [table({ label: "Rules", columns: COLUMNS, widths: WIDTHS }, active.map((rule) => ruleCells(here, rule))), el("div", { class: "system-add" }, add("Add a rule", "link"))]
        : emptyState({ icon: "list", title: system.rules.length === 0 ? "No rules yet" : "No rules to build",
          text: "A rule says how one thing should work. Write one, or ask Claude or Codex to suggest some.", action: add("Write a rule", "primary") })),
    learned.length > 0 && section(`Learned about all of ${system.name}`, lessonList(ctx, learned)),
    handoff && section(`Where ${who(handoff.by)} left off, ${ago(handoff.at)}`, el("p", { class: "prose" }, handoff.text)),
    off.length > 0 && section("Off limits to agents", el("div", { class: "system-rules system-off" },
      table({ label: "Off limits to agents", columns: COLUMNS, widths: WIDTHS, hideHead: true }, off.map(({ name, item, ref }) => offCells(ctx, name, item, ref))))));
}

function ruleCells(here: Here, rule: Rule): Child[] {
  const { ctx, plan, system } = here;
  const ref = { system: system.id, rule: rule.id };
  const { kind, problem } = markOf(plan, ref);
  const others = problemsAbout(plan, ref).filter((p) => p !== problem);
  const edit = waitingEdit(plan, ref);
  const words = `${markText[kind]}${problem ? `, problem ${problem.no}` : ""}`;
  const marked: HTMLButtonElement = el("button", {
    type: "button", class: "mark-button", title: `${words}. Click to change the mark`, "aria-label": `${words}. Change the mark of "${short(rule.text)}"`,
    key: markKey(rule.id), onclick: () => openMarkMenu(ctx, marked, ref),
  }, mark(kind, problem?.no));
  marked.firstElementChild?.setAttribute("aria-hidden", "true");
  marked.firstElementChild?.removeAttribute("title");
  const more = iconButton("ellipsis", `More for "${short(rule.text)}"`, () => ruleMenu(here, more, rule), { key: `more for ${rule.id}` });

  return [
    marked,
    [cell(rule.text), problem && el("div", { class: "same-number" }, firstProblem(ctx, plan, problem, ref)),
      others.map((p) => el("div", null, problemLink(ctx, p, problemWords(plan, p, ref)))),
      edit && button(`${who(edit.by)} suggests new words`, () => ctx.go({ at: "submission", submission: edit.id }), { kind: "link", small: true, key: `edit of ${rule.id}` })],
    made(here, rule),
    lessonsFor(plan, ref).length > 0 ? el("div", { class: "stack" }, lessonsFor(plan, ref).map(lessonText)) : el("span", { class: "muted nothing" }, "Nothing yet"),
    more,
  ];
}

/** The mark in front of the rule already shows this number, so here it is only read out. */
function firstProblem(ctx: PanelContext, plan: Plan, problem: Problem, ref: Required<RuleRef>): HTMLElement {
  const words = problemWords(plan, problem, ref);
  const link = problemLink(ctx, problem, words);
  link.setAttribute("aria-label", `${words}, problem ${problem.no}`);
  return link;
}

/** Names the other rule, so it is clear what is wrong before anything is opened. */
function problemWords(plan: Plan, problem: Problem, ref: Required<RuleRef>): string {
  if (problem.kind === "look_into") return `Look into: ${short(problem.title, 100)}`;
  const other = problem.about.find((a) => a.rule !== undefined && (a.system !== ref.system || a.rule !== ref.rule));
  const text = other && findRule(plan, other)?.text;
  if (!other || !text) return `Contradicts: ${short(problem.title, 100)}`;
  return other.system === ref.system ? `Contradicts "${short(text, 80)}"` : `Contradicts ${short(systemName(plan, other.system), 40)}: "${short(text, 80)}"`;
}

const waitingEdit = (plan: Plan, ref: Required<RuleRef>): Submission | undefined =>
  waitingSubmissions(plan).find((s) => s.changes.some((c) => c.type === "edit_rule" && c.system === ref.system && c.rule === ref.rule));

function made(here: Here, rule: Rule): HTMLElement {
  const { ctx, system, plan, files } = here;
  const item: ItemRef = { kind: "rule", system: system.id, rule: rule.id };
  const report = waitingReport(plan, item);
  return el("div", { class: "system-made" },
    // "Not made" next to a report that says it is made would only confuse.
    (!report || rule.build !== "not_made") && buildState(rule),
    report && el("div", null,
      button("Waiting for your OK", () => ctx.go({ at: "submission", submission: report.id }), { kind: "link", key: `report on ${rule.id}` }),
      el("div", { class: "build-detail" }, `${who(report.by)} ${reportWords(report, rule.id)}, ${ago(report.at)}`)),
    !report && rule.build === "connected" && button("I checked it in Studio", () => ctx.act({ do: "confirm", item, kind: "studio" }), { kind: "link", small: true, key: `checked ${rule.id}` }),
    files.has(rule.id) && rule.files.length > 0 && el("div", { class: "system-files" },
      el("div", { class: "build-detail" }, rule.files.length === 1 ? "Linked file" : "Linked files"),
      el("ul", null, rule.files.map((file) => el("li", null, file, rule.stale?.file === file && el("span", { class: "muted" }, `, changed ${shortDate(rule.stale.at)}`)))),
      el("div", { class: "build-detail" }, "SuperWire only sees when a file changes. It never opens it.")));
}

function reportWords(report: Submission, rule: Id): string {
  const change = report.changes.find((c) => c.type === "report_build" && "rule" in c.target && c.target.rule === rule);
  if (change?.type !== "report_build") return "sent a report";
  if (change.testPassed) return "says it is made and tested";
  return change.build === "connected" ? "says it is made" : "says it is not made";
}

function offCells(ctx: PanelContext, name: string, item: Trackable, ref: ItemRef): Child[] {
  const removed = item.status === "removed";
  return [
    icon(removed ? "ban" : "pause"),
    cell(name, null, { strike: removed }),
    cell(statusText[item.status], item.statusNote && `By you, ${shortDate(item.statusNote.at)}`),
    el("span", { class: "prose" }, item.statusNote?.reason || "No reason was written down."),
    iconButton("chevron-right", `See more or reopen "${short(name)}"`, () => ctx.go({ at: "removed", item: ref }), { key: `off ${ref.kind === "rule" ? ref.rule : ref.kind === "wire" ? ref.wire : ref.system}` }),
  ];
}

// ---------- Lessons ----------

const lessonsFor = (plan: Plan, ref: Required<RuleRef>): Lesson[] =>
  plan.lessons.filter((l) => typeof l.appliesTo === "object" && l.appliesTo.system === ref.system && l.appliesTo.rule === ref.rule);

// ---------- What can be done to a rule or connection ----------

function ruleMenu(here: Here, anchor: HTMLElement, rule: Rule): void {
  const { plan, system, files } = here;
  const item: ItemRef = { kind: "rule", system: system.id, rule: rule.id };
  const lessons = lessonsFor(plan, { system: system.id, rule: rule.id });
  const shown = files.has(rule.id);
  menu(anchor, [
    { label: "Edit the words", icon: "pencil", onPick: () => void editRule(here, rule) },
    ...confirmItems(here, item, rule),
    ...(rule.files.length > 0 ? [{
      label: `${shown ? "Hide" : "Show"} ${count(rule.files.length, "linked file")}`, icon: "files",
      onPick: () => {
        if (shown) files.delete(rule.id);
        else files.add(rule.id);
        here.redraw();
      },
    }] : []),
    ...lessons.map((l) => lessonItem(here.ctx, l)),
    ...offItems(here, item, rule.text, `more for ${rule.id}`),
  ]);
}

/** Proof only a person can give. */
function confirmItems({ ctx }: Here, item: ItemRef, made: Trackable): MenuItem[] {
  const say = (kind: "studio" | "human") => () => ctx.act({ do: "confirm", item, kind });
  const proof = made.build === "proven" ? made.proof?.kind : undefined;
  return [
    ...(proof === "studio" ? [] : [{ label: "I checked it in Studio", detail: "It counts as made and working", icon: "eye", onPick: say("studio") }]),
    ...(proof ? [] : [{ label: "Approve without checking", detail: "It counts as made because you say so", icon: "circle-check", onPick: say("human") }]),
  ];
}

function offItems({ ctx }: Here, item: ItemRef, name: string, focus: string): (MenuItem | "line")[] {
  const ask = async (status: "on_hold" | "removed"): Promise<void> => {
    const hold = status === "on_hold";
    const done = await reasonDialog({
      title: hold ? `Put "${short(name)}" on hold?` : `Remove "${short(name)}"?`,
      text: `Claude and Codex ${hold ? "leave it alone" : "can't build it or suggest it again"} until you reopen it. They will read your reason.`,
      placeholder: hold ? "Such as: waiting until trading works" : "Such as: players ignored it",
      confirm: hold ? "Put on hold" : "Remove it",
      run: (reason) => ctx.act({ do: "setStatus", item, status, reason }),
    });
    if (!done) return focusOn(focus);
    if (item.kind === "system") return ctx.go({ at: "removed", item });
    toast(hold ? "On hold. You find it under Off limits to agents" : "Removed. You find it under Off limits to agents");
    focusOn("Add a rule");
  };
  return [
    "line",
    { label: "Put on hold", detail: "Not now, maybe later", icon: "pause", onPick: () => void ask("on_hold") },
    { label: "Remove on purpose", detail: "It stays on record, so nobody rebuilds it", icon: "ban", onPick: () => void ask("removed") },
  ];
}

async function addRule({ ctx, system }: Here, text: string): Promise<void> {
  const { plan } = ctx.state();
  const taken = ((plan && findSystem(plan, system.id)) ?? system).rules.map((r) => r.id);
  await ctx.act({ do: "edit", changes: [{ type: "add_rule", system: system.id, id: slug(text, taken), text }] });
}

async function editRule({ ctx, system }: Here, rule: Rule): Promise<void> {
  const proof = { test: "its test", studio: "your check in Studio", human: "your approval" };
  const lost = [rule.valid && "Valid", rule.proof && proof[rule.proof.kind]].filter((part): part is string => Boolean(part));
  await askForText({
    title: "Edit this rule", label: "How should it work?", value: rule.text, confirm: "Save", focus: `more for ${rule.id}`,
    ...(lost.length > 0 ? { hint: `New words clear ${listOf(lost)}, because ${lost.length > 1 ? "those were" : "that was"} about the old words.` } : {}),
    save: (text) => ctx.act({ do: "edit", changes: [{ type: "edit_rule", system: system.id, rule: rule.id, text }] }),
  });
}

// ---------- Asking for words ----------

/** One text in a dialog. It stays open with a message when saving fails, so nothing typed is lost. */
async function askForText(ask: { title: string; label: string; value?: string; placeholder?: string; hint?: string; confirm: string; focus: string; save(text: string): Promise<unknown> }): Promise<void> {
  const { title, label, value = "", placeholder, hint, confirm, focus, save } = ask;
  const words = field({ label, value, multiline: true, ...(placeholder ? { placeholder } : {}), ...(hint ? { hint } : {}) });
  await dialog({
    title, content: words.element, confirm,
    run: () => {
      const text = words.value();
      if (!text) return refuse(words, "Write something first.");
      return text === value || save(text);
    },
  });
  focusOn(focus);
}

function refuse(words: ReturnType<typeof field>, message: string): false {
  words.setError(message);
  words.input.focus();
  return false;
}
