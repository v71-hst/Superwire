import { slug } from "../../core/changes";
import { wiresBetween } from "../../core/checks";
import { traceDesign } from "../../core/trace";
import type { CreateView, PanelContext, Route } from "../../shared/protocol";
import type { FoundProblem, Id, Plan, Problem, System, TraceStep, Walkthrough } from "../../shared/types";
import { count, findSystem, listOf, systemName, systemRoute, wireSentence } from "../text";
import {
  addStyles, button, card, dialog, el, emptyState, field, group, icon, iconButton, liveView, mark, menu, messageOf, notice, panel, path, popover,
  replaceKeeping, row, searchField, sheet, toast, type Child, type Field, type MenuItem, type PathStep,
} from "../ui";
import { askToConnect } from "./wireDialogs";
import css from "./walkthrough.css";

type Walk = Pick<Walkthrough, "name" | "steps">;
type Trace = ReturnType<typeof traceDesign>;

interface Draft {
  /** The saved walkthrough these words will replace. Without it, saving makes a new one. */
  editing?: Walkthrough;
  name: string;
  /** key keeps a step's text field its own while steps move around it. */
  steps: { key: number; system: Id; what: string }[];
}

addStyles(css);

let nextKey = 0;
/** Lives as long as the tab, so looking at a problem or going back never loses what someone wrote. */
let draft: Draft = { name: "", steps: [] };
/** The walkthrough whose screen should show the draft again after a visit to one of its problems. */
let resumeOn: Id | null = null;

/**
 * The game as a player meets it, step by step, with problems where they would happen.
 * Also where a person writes a new one. An empty id opens straight on that.
 */
export const createWalkthrough: CreateView = (ctx) => {
  const here = ctx.route();
  const id: Id = here.at === "walkthrough" ? here.walkthrough : "";
  // One that was opened to edit and left as it was is not a draft to go on with.
  if (resumeOn !== id && draft.editing && !hasDraft()) draft = { name: "", steps: [] };
  let writing = id === "" || resumeOn === id;
  resumeOn = null;

  const setWriting = (on: boolean): void => {
    if (!on && draft.editing && !hasDraft()) draft = { name: "", steps: [] };
    if (!on && id === "") return ctx.back();
    writing = on;
    view.redraw();
    for (const node of view.element.querySelectorAll("[data-scroll]")) node.scrollTop = 0;
    view.element.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
  };
  const writer = createWriter(ctx, {
    redraw: () => view.redraw(),
    element: () => view.element,
    close: () => setWriting(false),
    leave: (route) => { resumeOn = id; ctx.go(route); },
  });

  const view = liveView(ctx, () => {
    const { plan } = ctx.state();
    if (!plan) return null;
    if (writing) return writer.draw(plan);
    const walk = plan.walkthroughs.find((w) => w.id === id);
    return walk ? reading(ctx, plan, walk, () => setWriting(true)) : null;
  });

  // Escape closes the draft first. main.ts would leave the whole screen.
  const onKey = (event: KeyboardEvent): void => {
    if (event.key !== "Escape" || !writing || id === "" || document.querySelector("dialog[open], .menu")) return;
    if (document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement) return;
    event.preventDefault();
    setWriting(false);
  };
  document.addEventListener("keydown", onKey, true);
  return { element: view.element, dispose: () => { document.removeEventListener("keydown", onKey, true); view.dispose(); } };
};

// ---------- Following one ----------

function reading(ctx: PanelContext, plan: Plan, walk: Walkthrough, write: () => void): Child {
  const trace = traceDesign(plan, walk);
  const go = (route: Route): void => ctx.go(route);
  const others = plan.walkthroughs.filter((w) => w.id !== walk.id);
  const newOne: MenuItem = { label: hasDraft() ? keepWriting() : "Write a new one", icon: "pencil", onPick: write };
  const elsewhere = (event: MouseEvent): void => menu(event.currentTarget as HTMLElement, [
    ...others.map((w): MenuItem => ({ label: w.name, icon: "footprints", detail: shortSummary(traceDesign(plan, w)), onPick: () => go({ at: "walkthrough", walkthrough: w.id }) })),
    "line", newOne,
  ]);
  const more = (event: MouseEvent): void => menu(event.currentTarget as HTMLElement, [
    { label: "Edit this walkthrough", icon: "pencil", onPick: () => {
      if (!hasDraft() || draft.editing?.id !== walk.id) replaceDraft({ editing: walk, name: walk.name, steps: walk.steps.map((s) => ({ ...s, key: nextKey++ })) }, "Your other draft was replaced", write);
      write();
    } },
    { label: "Write a changed copy", icon: "files", onPick: () => {
      replaceDraft({ name: `${walk.name} 2`, steps: walk.steps.map((s) => ({ ...s, key: nextKey++ })) }, "Your other draft was replaced", write);
      write();
    } },
    { label: "Take it out of the plan", icon: "archive", onPick: () => takeOut(ctx, walk) },
  ]);

  return [
    panel({
      back: ctx, compact: true, title: walk.name, actions: iconButton("ellipsis", "More", more),
      subtitle: `What a player goes through, one step at a time. ${summary(trace)}`,
    }, el("div", { class: "walk-buttons" },
      firstThing(ctx, plan, trace),
      others.length > 0
        ? button("Walk through something else", elsewhere, { wide: true })
        : button(hasDraft() ? keepWriting() : "Write a new walkthrough", write, { wide: true }))),
    sheet({ title: walk.name, hideTitle: true, clear: true }, follow(ctx, plan, walk, trace, go)),
  ];
}

/** The one thing to do next: the first problem a player would hit, or the first gap when nothing has a number. */
function firstThing(ctx: PanelContext, plan: Plan, trace: Trace): Child {
  const no = trace.steps.flatMap((s) => s.problems)[0];
  const problem = plan.problems.find((p) => p.no === no);
  if (problem) return button(`Start with problem ${problem.no}`, () => ctx.go({ at: "problem", problem: problem.id }), { kind: "primary", wide: true });
  const [from, to] = trace.found[0]?.about ?? [];
  return from && to && button(`Connect ${systemName(plan, from.system)} and ${systemName(plan, to.system)}`, () => void askToConnect(ctx, from.system, to.system), { kind: "primary", wide: true });
}

function summary(trace: Trace): string {
  const problems = new Set(trace.steps.flatMap((s) => s.problems)).size;
  const noted = trace.steps.filter((s) => s.notes.length > 0).length;
  const met = [problems > 0 && count(problems, "problem"), trace.found.length > 0 && count(trace.found.length, "gap")].filter((x) => x !== false);
  const words = [met.length > 0 && `It runs into ${listOf(met)}.`, noted > 0 && `There is a note beside ${count(noted, "step")}.`].filter(Boolean);
  return words.length > 0 ? words.join(" ") : "Nothing gets in the way.";
}

function shortSummary(trace: Trace): string {
  const numbers = [...new Set(trace.steps.flatMap((s) => s.problems))].sort((a, b) => a - b);
  if (numbers.length > 0) return `Runs into ${numbers.length === 1 ? "problem" : "problems"} ${listOf(numbers)}`;
  return trace.found.length > 0 ? `Runs into ${count(trace.found.length, "gap")}` : "No problems on the way";
}

function takeOut(ctx: PanelContext, walk: Walkthrough): void {
  void dialog({
    title: `Take "${walk.name}" out of the plan?`,
    text: "Only this walkthrough goes, into the archive. Its systems, rules and problems stay as they are.",
    confirm: "Take it out",
    run: () => ctx.act({ do: "archive", kind: "walkthroughs", id: walk.id }),
  }).then((done) => {
    if (!done) return;
    toast(`"${walk.name}" is out of the plan`);
    ctx.back();
  });
}

// ---------- The path itself ----------

/** The steps joined by lines. What a player runs into branches off where it happens. */
function follow(ctx: PanelContext, plan: Plan, walk: Walk, trace: Trace, go: (route: Route) => void): HTMLElement {
  const loose: boolean[] = [];
  const steps = trace.steps.map((step, i): PathStep => {
    const next = trace.steps[i + 1];
    const problems = step.problems.flatMap((no) => plan.problems.find((p) => p.no === no) ?? []);
    const gap = next && trace.found.find((f) => isBetween(f, step.system, next.system));
    const system = findSystem(plan, step.system);
    const notes = [
      ...problems.map((p) => branch(p.kind, row({ lead: mark(p.kind, p.no), title: p.title, detail: clamp(p.detail), onOpen: () => go({ at: "problem", problem: p.id }) }),
        next && p.key?.startsWith("no-step:") && connectButton(ctx, step.system, next.system))),
      gap && next && branch(gap.kind, row({ lead: mark(gap.kind), title: gap.title, detail: gap.detail }), connectButton(ctx, step.system, next.system)),
      ...step.notes.map((text) => branch(null, row({ lead: "info", ...splitNote(text), ...(system ? { onOpen: () => go(systemRoute(plan, system.id)) } : {}) }))),
    ].filter((n) => n !== undefined);
    const label = next && linkLabel(plan, step, next);
    const tone = problems.some((p) => p.kind === "contradicts") ? "contradicts" as const : problems[0]?.kind ?? gap?.kind;
    loose.push(next !== undefined && step.wire === undefined && next.system !== step.system);
    return {
      icon: stepIcon(system), title: systemName(plan, step.system), detail: step.what || "Say what the player does here",
      ...(system ? { onOpen: () => go(systemRoute(plan, system.id)) } : {}),
      ...(next || notes.length > 0 ? { next: { notes, ...(label ? { label } : {}), ...(tone ? { tone } : {}) } } : {}),
    };
  });
  const list = path(walk.name, steps);
  list.classList.add("walk");
  [...list.children].forEach((item, i) => { if (loose[i]) item.classList.add("walk-loose"); });
  return list;
}

const isBetween = (found: FoundProblem, a: Id, b: Id): boolean => a !== b && [a, b].every((id) => found.about.some((ref) => ref.system === id));

const stepIcon = (system: System | undefined): string =>
  !system ? "box" : system.status === "on_hold" ? "pause" : system.status === "removed" ? "ban" : system.icon ?? "box";

/** Only the verb when it reads downwards. Walked against its arrow, a wire needs its whole sentence to make sense. */
function linkLabel(plan: Plan, step: TraceStep, next: TraceStep): string | null {
  if (step.system === next.system) return null;
  const wire = plan.wires.find((w) => w.id === step.wire);
  if (!wire) return wiresBetween(plan, step.system, next.system).some((w) => w.status === "on_hold") ? "On hold" : "Not connected";
  return wire.from === step.system ? wire.label : wireSentence(plan, wire);
}

const LINE: Record<Problem["kind"], string> = { contradicts: "var(--contradicts)", look_into: "var(--look)" };

function branch(kind: Problem["kind"] | null, ...children: Child[]): HTMLElement {
  return el("div", { class: "group-rows", style: { "--line": kind ? LINE[kind] : "var(--link)" } }, children);
}

/** "Daily gifts is on hold (3 Dec 2026): Waiting for art." reads better with the reason on its own line. */
function splitNote(text: string): { title: string; detail?: string } {
  const end = text.indexOf("): ");
  return end < 0 ? { title: text } : { title: text.slice(0, end + 1), detail: text.slice(end + 3) };
}

const clamp = (text: string): HTMLElement => el("span", { class: "walk-clamp" }, text);

const connectButton = (ctx: PanelContext, from: Id, to: Id): HTMLElement =>
  el("div", { class: "walk-fix" }, button("Connect them", () => void askToConnect(ctx, from, to), { small: true }));

// ---------- Writing a new one ----------

/** Whether there are words to lose. Opening one to edit it is not enough. */
function hasDraft(): boolean {
  const { editing, name, steps } = draft;
  if (!editing) return name.trim() !== "" || steps.length > 0;
  return name !== editing.name || steps.length !== editing.steps.length || steps.some((s, i) => s.system !== editing.steps[i]!.system || s.what !== editing.steps[i]!.what);
}

const keepWriting = (): string => (draft.editing ? `Keep editing "${draft.editing.name}"` : "Keep writing your new one");

/** Swaps the draft. If that throws away someone's words, they can take it back. */
function replaceDraft(next: Draft, words: string, changed: () => void): void {
  const old = draft, lost = hasDraft();
  draft = next;
  if (lost) toast(words, { action: { label: "Undo", onClick: () => { draft = old; changed(); } } });
}

interface WriterHost {
  redraw(): void;
  element(): HTMLElement;
  close(): void;
  /** Opens another screen, and comes back to the draft. */
  leave(route: Route): void;
}

function createWriter(ctx: PanelContext, host: WriterHost): { draw(plan: Plan): Child } {
  let failed: string | null = null;
  let saving = false;
  /** The fields on screen now, so saving can point at the one that is missing something. */
  let name: Field, whats: Field[] = [];
  let few: HTMLElement;
  let preview: HTMLElement;

  const redraw = (): void => { failed = null; host.redraw(); };
  const focus = (key: string): void => host.element().querySelector<HTMLElement>(`[data-key="${key}"]`)?.focus();

  function draw(plan: Plan): Child {
    const steps = draft.steps;
    name = field({ label: "What is the player doing?", placeholder: "Such as: Buy an egg", value: draft.name, key: "walk-name", onInput: (value) => { draft.name = value; drawPreview(); } });
    whats = steps.map((step) => field({
      label: "What happens here?", placeholder: "Such as: You pay 250 coins", value: step.what, multiline: true, key: `walk-what-${step.key}`,
      onInput: (value) => { step.what = value; drawPreview(); },
    }));
    few = el("div", { class: "field-error", role: "alert", hidden: true });
    preview = el("div", null, showPreview(plan));
    return [
      panel({
        back: { back: host.close }, title: draft.editing ? "Edit walkthrough" : "New walkthrough",
        subtitle: "Pick the systems a player meets, in order. Anything that gets in their way shows up beside the steps.",
        actions: !draft.editing && hasDraft() && button("Start over", () => { replaceDraft({ name: "", steps: [] }, "Your draft was cleared", redraw); redraw(); focus("walk-name"); }, { kind: "link" }),
        foot: el("div", { class: "stack-s" },
          failed && notice("triangle-alert", "The walkthrough wasn't saved", `${failed} Everything you wrote is still here.`),
          button(draft.editing ? "Save the changes" : "Save this walkthrough", save, { kind: "primary", wide: true })),
      },
      name.element,
      el("section", { class: "group", "aria-label": "Steps" },
        el("div", { class: "group-head" }, el("h2", { class: "section-title" }, "Steps")),
        steps.map((step, i) => stepCard(plan, i, whats[i]!)),
        few,
        button(steps.length === 0 ? "Pick the first system" : "Add the next step", (event) => add(event.currentTarget as HTMLElement), { wide: true, icon: "plus", key: "walk-add" }))),
      sheet({ title: "How it plays", hideTitle: true, clear: true }, preview),
    ];
  }

  function stepCard(plan: Plan, i: number, what: Field): HTMLElement {
    const step = draft.steps[i]!, title = systemName(plan, step.system);
    return el("div", { role: "group", "aria-label": `Step ${i + 1}, ${title}` }, card(el("div", { class: "walk-step" },
      icon(stepIcon(findSystem(plan, step.system))), el("div", { class: "row-title grow" }, title),
      i > 0 && iconButton("arrow-up", `Move ${title} up`, () => { draft.steps.splice(i - 1, 0, ...draft.steps.splice(i, 1)); redraw(); }, { key: `walk-up-${step.key}` }),
      iconButton("x", `Take ${title} out`, () => { draft.steps.splice(i, 1); redraw(); focus("walk-add"); }, { key: `walk-out-${step.key}` })),
    what.element));
  }

  function add(anchor: HTMLElement): void {
    pickSystem(ctx, anchor, draft.steps.at(-1)?.system, (system) => {
      const key = nextKey++;
      draft.steps.push({ key, system, what: "" });
      redraw();
      focus(`walk-what-${key}`);
      host.element().querySelector(`[data-key="walk-add"]`)?.scrollIntoView({ block: "nearest" });
    });
  }

  function showPreview(plan: Plan): Child {
    if (draft.steps.length === 0) {
      return emptyState({ icon: "footprints", title: "No steps yet", text: "Pick the first system a player meets. The path is drawn here as you go." });
    }
    const walk = { name: draft.name.trim() || "This walkthrough", steps: draft.steps };
    return follow(ctx, plan, walk, traceDesign(plan, walk), host.leave);
  }

  /** Only the path, because swapping a field out while someone types breaks accents and other composed letters. */
  function drawPreview(): void {
    const { plan } = ctx.state();
    if (plan) replaceKeeping(preview, showPreview(plan));
  }

  /** Points at the first thing that is missing. */
  function ready(plan: Plan): boolean {
    const complain = (at: Field, words: string): false => { at.setError(words); at.input.focus(); return false; };
    if (!draft.name.trim()) return complain(name, "Give it a name first.");
    if (plan.walkthroughs.some((w) => w.id !== draft.editing?.id && w.name.trim().toLowerCase() === draft.name.trim().toLowerCase())) return complain(name, "You already have a walkthrough with this name.");
    if (draft.steps.length < 2) {
      few.replaceChildren(icon("circle-alert", "small"), el("span", null, "Add at least 2 steps, so there is something to follow."));
      few.hidden = false;
      focus("walk-add");
      return false;
    }
    const empty = whats[draft.steps.findIndex((s) => !s.what.trim())];
    return empty ? complain(empty, "Say what the player does here.") : true;
  }

  async function save(): Promise<void> {
    const { plan } = ctx.state();
    if (!plan || saving || !ready(plan)) return;
    const { editing } = draft, title = draft.name.trim(), id = editing?.id ?? slug(title, plan.walkthroughs.map((w) => w.id));
    const steps = draft.steps.map(({ system, what }) => ({ system, what: what.trim().replace(/\s+/g, " ") }));
    saving = true;
    try {
      await ctx.act(editing ? { do: "editWalkthrough", walkthrough: id, name: title, steps } : { do: "edit", changes: [{ type: "add_walkthrough", id, name: title, steps }] });
      draft = { name: "", steps: [] };
      toast(editing ? `"${title}" is changed` : `"${title}" is in the plan`);
      const here = ctx.route();
      if (here.at === "walkthrough" && here.walkthrough === id) host.close();
      else ctx.go({ at: "walkthrough", walkthrough: id });
    } catch (error) {
      failed = messageOf(error);
      host.redraw();
    } finally {
      saving = false;
    }
  }

  return { draw };
}

/** A small search for the next system, with the ones connected to the last step first. */
function pickSystem(ctx: PanelContext, anchor: HTMLElement, after: Id | undefined, onPick: (system: Id) => void): void {
  const results = el("div", { class: "walk-results", "data-scroll": true });
  const search = searchField({ label: "Find a system", onInput: (value) => show(value) });
  search.input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    // Picking moves focus to the step's text, where this same key press would add a line.
    event.preventDefault();
    results.querySelector<HTMLElement>("button")?.click();
  });

  function show(query: string): void {
    const { plan } = ctx.state();
    if (!plan) return;
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const open = plan.systems.filter((s) => s.status === "active" && words.every((w) => s.name.toLowerCase().includes(w)));
    const wireTo = (s: System) => after === undefined || s.id === after ? undefined : wiresBetween(plan, after, s.id).find((w) => w.status === "active");
    const item = (s: System): HTMLElement => {
      const wire = wireTo(s);
      return row({ lead: s.icon ?? "box", title: s.name, ...(wire ? { detail: wireSentence(plan, wire) } : {}), trail: icon("plus", "small"), onOpen: () => { close(); onPick(s.id); } });
    };
    const near = open.filter(wireTo), rest = open.filter((s) => !near.includes(s));
    results.replaceChildren(...[
      group(`Connected to ${after === undefined ? "" : systemName(plan, after)}`, near.map(item)),
      group(near.length > 0 ? "Everything else" : "Systems", rest.map(item)),
      open.length === 0 && emptyState({ icon: "search", title: "No system with that name", text: "Try fewer letters. Systems that are on hold or removed are left out." }),
    ].filter((n) => n instanceof Node));
  }

  show("");
  const close = popover(anchor, "Pick a system", el("div", { class: "walk-picker" }, search.element, results));
}
