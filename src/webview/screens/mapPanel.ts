import { normalise, slug, usedIds } from "../../core/changes";
import type { CreateView, PanelContext, Route } from "../../shared/protocol";
import type { Id, Lesson, OutsideEdit, Plan, Problem, RemovedGameRule, Submission, System, Walkthrough } from "../../shared/types";
import {
  ago, buildText, capital, count, documentNews, findRule, findSystem, listOf, madeText, markOf, marksOn, markText, needsYou, numbersOnWalk, offText, openProblems, problemsAbout, problemSubtitle,
  routeExists, systemName, systemRoute, shortDate, unsortedNotes, waitingSubmissions, whenText, who, wireSentence, type MarkKind,
} from "../text";
import {
  addStyles, button, buttons, dialog, el, emptyState, field, floater, group, icon, iconButton, liveView, mapView, mark, menu, messageOf, notice, panel, reasonDialog, row, searchField, section, selectField, toast, toggle, type Child, type Field,
} from "../ui";
import { lessonList } from "./lessons";
import { focusOn, short } from "./markMenu";
import { plainWriting } from "../../core/writing";
import css from "./mapPanel.css";

addStyles(css);

/** How many rows a group shows before it offers the rest. */
const SHORT = 5;

/** Outlives the screen, so Back returns to the same search or list. */
const kept = {
  query: "",
  /** Shows every system as a list, which is the map for anyone who can't use the canvas. */
  allSystems: false,
  /** Shows what counts for the whole game. It lies over a search, so Back returns to the matches. */
  wholeGame: false,
  expanded: new Set<string>(),
  /** What was last opened from here. */
  opened: null as Route | null,
  /** True while accepted files are being saved, one by one. */
  accepting: false,
  /** Why the last Accept did not work. It is shown next to that file, because that is where they are looking. */
  refused: null as { path: string; why: string } | null,
};

interface Screen {
  ctx: PanelContext;
  plan: Plan;
  open(route: Route): () => void;
  /** Draws again, and keeps the keyboard on this page when the button that was used is gone. */
  redraw(): void;
  /** Changes what the panel lists and starts at its top. */
  show(change: () => void): void;
  /** Shows the rest of a shortened group. */
  expand(title: string, from: number): void;
  /** Leaves the page about the whole game, a search, a filter or the list of systems. */
  back(): void;
}

/** The home screen: what needs the person, search and the legend. */
export const createMapPanel: CreateView = (ctx) => {
  const start = ctx.state().plan;
  // Once the thing they searched for has been dealt with, the search is over too.
  if (kept.opened && start && !routeExists(start, kept.opened)) kept.query = "";
  kept.opened = null;

  const find = (selector: string): HTMLElement | null => view.element.querySelector<HTMLElement>(selector);
  const redraw = (): void => {
    view.redraw();
    if (document.activeElement === document.body) find("h1")?.focus({ preventScroll: true });
  };
  const redrawAtTop = (): void => {
    view.redraw();
    find(".panel-body")?.scrollTo(0, 0);
  };
  const show = (change: () => void): void => {
    change();
    redrawAtTop();
    find("h1")?.focus();
  };
  const expand = (title: string, from: number): void => {
    kept.expanded.add(title);
    view.redraw();
    // The first row that was hidden is where the button they pressed used to be.
    const next = find(`section[aria-label="${CSS.escape(title)}"] > .group-rows`)?.children[from];
    (next instanceof HTMLButtonElement ? next : next?.querySelector("button"))?.focus();
  };
  const back = (): void => {
    if (kept.wholeGame) {
      show(() => { kept.wholeGame = false; });
      return find("[data-key='whole game']")?.focus();
    }
    if (kept.query.trim()) return show(() => { kept.query = ""; });
    if (mapView.filter()) return show(() => mapView.setFilter(null));
    show(() => { kept.allSystems = false; });
    find("[data-key='all systems']")?.focus();
  };

  const view = liveView(ctx, () => {
    const { plan } = ctx.state();
    if (!plan) return null;
    const screen: Screen = { ctx, plan, redraw, show, expand, back, open: (route) => () => { kept.opened = route; ctx.go(route); } };
    return [list(screen), plan.systems.length > 0 && [
      search(redrawAtTop), legend(redrawAtTop),
      floater("bottom-right", el("div", { class: "glass toolbar" }, iconButton("maximize", "Show the whole map", () => mapView.fit()))),
    ]];
  });

  /** Escape leaves a search, filter or list here, before main.ts takes it to mean the previous page. */
  const onKey = (event: KeyboardEvent): void => {
    const atHome = !kept.wholeGame && !kept.query.trim() && !mapView.filter() && !kept.allSystems;
    if (event.key !== "Escape" || atHome || document.querySelector("dialog[open], .menu")) return;
    event.preventDefault();
    back();
  };
  document.addEventListener("keydown", onKey, { capture: true });
  const stop = mapView.onFilter(view.redraw);
  return { element: view.element, dispose: () => { document.removeEventListener("keydown", onKey, { capture: true }); stop(); view.dispose(); } };
};

function list(screen: Screen): HTMLElement {
  const filter = mapView.filter();
  if (kept.wholeGame) return wholeGame(screen);
  if (kept.query.trim()) return results(screen, filter);
  if (filter) return marked(screen, filter);
  return kept.allSystems ? everySystem(screen) : home(screen);
}

// ---------- Home ----------

function home(screen: Screen): HTMLElement {
  const { ctx, plan } = screen;
  const state = ctx.state();
  const total = needsYou(state);
  const problems = openProblems(plan);
  const broken = state.outsideEdits.filter((e) => e.broken);
  const empty = plan.systems.length === 0;
  const alone = !state.agents.some((a) => a.connected);

  const title = total > 0 ? count(total, "thing needs you", "things need you") : empty ? "Your plan is empty" : "Nothing needs you";
  const subtitle = state.connectionError || broken.length > 0 || empty ? undefined
    : total === 0 ? "Your rules agree with each other, and nothing waits for your OK."
    : problems.some((p) => p.kind === "contradicts") && "Start with what contradicts. Agents leave those rules alone until you decide.";
  // An empty plan asks for an agent in its own words, and so does the notice about the connection.
  const foot = !(alone && (empty || state.connectionError)) && agents(screen);

  return panel({ eyebrow: plan.game.name, title, subtitle, foot, footStyle: "quiet" },
    state.connectionError && notice("unplug", "Claude and Codex can't connect", state.connectionError,
      button("Try again", () => ctx.act({ do: "retryConnection" }), { kind: "primary", wide: true })),
    broken.map((edit) => brokenFile(screen, edit)),
    problemGroup(screen, "contradicts", problems),
    problemGroup(screen, "look_into", problems),
    shortGroup(screen, "To approve", waitingSubmissions(plan), (s) => submissionRow(screen, s)),
    outsideEdits(screen, state.outsideEdits.filter((e) => !e.broken)),
    plan.notes.length > 0 && el("div", { class: "group-rows" }, notesRow(screen)),
    empty && emptyState({
      icon: "map", title: "Systems will appear on the map",
      text: `${alone ? "Connect Claude or Codex, then ask it" : "Ask Claude or Codex"} to describe your game, and approve what is right. Or add the first system yourself.`,
      action: [alone && !state.connectionError && connectButtons(ctx, bothAgents), button("Add a system", () => void addSystem(ctx), { small: true, icon: "plus" })],
    }),
    shortGroup(screen, "Try it", plan.walkthroughs, (w) => walkRow(screen, w), el("span", { class: "small muted" }, "Step by step, as a player")),
    !empty && plan.walkthroughs.length === 0 && group("Try it", [row({
      lead: "footprints", title: "Write a walkthrough", detail: "Step by step, as a player",
      onOpen: screen.open({ at: "walkthrough", walkthrough: "" }),
    })]),
    group("Read or write it", [row({
      lead: "book-open", key: "document", onOpen: screen.open({ at: "document" }),
      title: plan.sections.length > 0 ? "Game document" : "Write your game document", detail: documentNews(plan) || "Your whole game in one place, to read and write",
    })]),
    el("div", { class: "group-rows" }, row({
      lead: "globe", title: "For the whole game", key: "whole game", onOpen: openWholeGame(screen),
      detail: listOf([plan.game.rules.length > 0 && count(plan.game.rules.length, "rule"), gameLessons(plan).length > 0 && count(gameLessons(plan).length, "lesson")].filter((part) => part !== false))
        || (plan.game.pitch ? "Its name, idea and rules" : "Say what your game is about"),
    }), !empty && row({
      lead: "list", title: `All ${count(plan.systems.length, "system")}`, detail: "The map as a list", key: "all systems",
      onOpen: () => screen.show(() => { kept.allSystems = true; }),
    }), !empty && row({ lead: "plus", title: "Add a system", trail: el("span"), key: "add a system", onOpen: () => void addSystem(ctx) })));
}

const problemGroup = (screen: Screen, kind: Problem["kind"], problems: Problem[]): HTMLElement | null =>
  shortGroup(screen, markText[kind], problems.filter((p) => p.kind === kind), (p) => problemRow(screen, p));

/** A group that shows a few rows and offers the rest. */
function shortGroup<T>(screen: Screen, title: string, items: T[], draw: (item: T) => HTMLElement, action?: Child, limit = SHORT): HTMLElement | null {
  const more = items.length - limit;
  // Swapping one last row for a button would save no space.
  if (more <= 1 || kept.expanded.has(title)) return group(title, items.map(draw), action);
  return group(title, [
    ...items.slice(0, limit).map(draw),
    row({ lead: "chevron-down", title: `Show ${more} more`, trail: el("span"), key: `more ${title}`, onOpen: () => screen.expand(title, limit) }),
  ], action);
}

// ---------- Rows ----------

/** The same pictures the map uses. */
const offIcon = { on_hold: "pause", removed: "ban" } as const;

const problemRow = ({ plan, open }: Screen, p: Problem): HTMLElement =>
  row({ lead: mark(p.kind, p.no), title: p.title, detail: problemSubtitle(plan, p), onOpen: open({ at: "problem", problem: p.id }) });

const submissionRow = ({ open }: Screen, s: Submission): HTMLElement => row({
  lead: s.kind === "report" ? "hammer" : "pencil", title: s.title,
  detail: `From ${who(s.by)}, ${count(s.changes.length, "change")}, ${ago(s.at)}`, onOpen: open({ at: "submission", submission: s.id }),
});

function walkRow({ plan, open }: Screen, walk: Walkthrough): HTMLElement {
  const numbers = numbersOnWalk(plan, walk);
  return row({
    lead: "footprints", title: walk.name, onOpen: open({ at: "walkthrough", walkthrough: walk.id }),
    detail: `${count(walk.steps.length, "step")}, ${numbers.length ? `runs into ${numbers.length === 1 ? "problem" : "problems"} ${listOf(numbers)}` : "no problems on the way"}`,
  });
}

function notesRow({ plan, open }: Screen): HTMLElement {
  const left = unsortedNotes(plan);
  return row({
    lead: "notebook-pen", onOpen: open({ at: "notes" }),
    title: left ? "Sort your old notes" : "Finish your old notes",
    detail: left ? `${left} of ${plan.notes.length} left to sort` : "All sorted. Add the good ones to the plan",
  });
}

const systemRow = ({ plan, open }: Screen, s: System, detail = madeText(s)): HTMLElement => row({
  lead: s.status === "active" ? s.icon ?? "box" : offIcon[s.status], title: s.name, detail,
  dim: s.status === "on_hold", strike: s.status === "removed", onOpen: open(systemRoute(plan, s.id)),
});

// ---------- Files edited outside SuperWire ----------

/** What a plan file holds, in the person's words. Undefined for a file that is not in the plan yet. */
function fileName(plan: Plan, path: string): string | undefined {
  const [folder, file = ""] = path.split("/");
  const id: Id = file.replace(/\.json$/, "");
  const quoted = (words: string | undefined): string | undefined => words && `"${words}"`;
  switch (folder) {
    case "game.json": return "Your game's description";
    case "notes.json": return "The list of old notes";
    case "layout.json": return "The map's layout";
    case "systems": return findSystem(plan, id)?.name;
    case "wires": { const wire = plan.wires.find((w) => w.id === id); return wire && quoted(wireSentence(plan, wire)); }
    case "lessons": return quoted(plan.lessons.find((l) => l.id === id)?.failed);
    case "problems": { const problem = plan.problems.find((p) => p.id === id); return problem && `Problem ${problem.no}`; }
    case "walkthroughs": return quoted(plan.walkthroughs.find((w) => w.id === id)?.name);
    case "sections": { const section = plan.sections.find((s) => s.id === id); return section && `"${section.title}" in your document`; }
    case "submissions": return quoted(plan.submissions.find((s) => s.id === id)?.title);
    default: return undefined;
  }
}

const withoutStop = (text: string): string => text.trim().replace(/\.$/, "");

function brokenFile(screen: Screen, edit: OutsideEdit): HTMLElement {
  const { ctx, plan } = screen;
  const name = fileName(plan, edit.path);
  const title = `${name ?? "A new plan file"} can't be read`;
  const why = withoutStop(edit.summary);
  const safe = !name ? "The rest of your plan is safe." : why === title ? "Nothing is lost. You are seeing the last good copy, and so are Claude and Codex." : "Nothing is lost.";
  return el("div", { role: "group", "aria-label": title }, notice("file-exclamation-point", title, why === title ? safe : `${why}. ${safe}`,
    buttons(undoButton(screen, edit), openFile(ctx, edit))));
}

function outsideEdits(screen: Screen, edits: OutsideEdit[]): HTMLElement | null {
  const { ctx } = screen;
  const accept = async (chosen: OutsideEdit[]): Promise<void> => {
    kept.refused = null;
    kept.accepting = true;
    screen.redraw();
    for (const { path } of chosen) {
      try {
        await ctx.act({ do: "acceptOutsideEdit", path });
      } catch (error) {
        kept.refused = { path, why: messageOf(error) };
        break;
      }
    }
    kept.accepting = false;
    screen.redraw();
    if (!kept.refused) toast(`${count(chosen.length, "edit")} accepted. Claude and Codex see ${chosen.length === 1 ? "it" : "them"} now.`);
  };
  const draw = (edit: OutsideEdit): HTMLElement => {
    const summary = withoutStop(edit.summary);
    return el("div", { class: "outside-edit", role: "group", "aria-label": summary },
      row({ lead: "file-text", title: summary, detail: `${capital(ago(edit.at))}. Doesn't count until you accept it` }),
      buttons(openFile(ctx, edit), undoButton(screen, edit), button("Accept", () => accept([edit]), { small: true, disabled: kept.accepting })),
      kept.refused?.path === edit.path && el("div", { class: "field-error", role: "alert" }, icon("circle-alert", "small"), el("span", null, kept.refused.why)));
  };
  const all = edits.length > 1 && button(kept.accepting ? "Accepting..." : `Accept all ${edits.length}`, () => accept(edits), { kind: "link", small: true, key: "accept all", disabled: kept.accepting });
  // Pulling from Git can bring dozens of these at once.
  return shortGroup(screen, "Edited outside SuperWire", edits, draw, all, 3);
}

/** Undoing throws the edit away for good, so it asks first. */
function undoButton({ ctx, plan, redraw }: Screen, edit: OutsideEdit): HTMLElement {
  const name = fileName(plan, edit.path);
  const label = !edit.broken ? "Undo" : name ? "Put the good copy back" : "Delete it";
  return button(label, () => void dialog({
    title: !edit.broken ? "Undo this edit?" : name ? "Put the good copy back?" : "Delete this file?",
    text: name
      ? `${name} goes back to how SuperWire last saved it. The edit made outside SuperWire can't be brought back.`
      : "This file is not part of your plan yet, so it will be deleted. It can't be brought back.",
    confirm: !name ? "Delete the file" : edit.broken ? "Put it back" : "Undo the edit",
    run: () => ctx.act({ do: "revertOutsideEdit", path: edit.path }),
  }).then(redraw), { small: true });
}

const openFile = (ctx: PanelContext, edit: OutsideEdit): HTMLElement =>
  button("Open file", () => ctx.act({ do: "openPlanFile", path: edit.path }), { small: true, hint: "Opens the plan file in VS Code" });

// ---------- Agents ----------

function agents({ ctx, plan, open }: Screen): HTMLElement {
  const known = ctx.state().agents.map((a) => ({ ...a, name: who(a.name) }));
  const line = (name: string, words: string, system?: Id): HTMLElement => el("li", null, system
    ? el("button", { type: "button", class: "agent", key: `agent ${name} ${system}`, onclick: open(systemRoute(plan, system)) }, icon("bot", "small"), el("span", null, words), icon("chevron-right", "small"))
    : el("div", { class: "agent" }, icon("bot", "small"), el("span", null, words)));
  const names = (connected: boolean): string[] => [...new Set(known.filter((a) => !a.workingOn && a.connected === connected).map((a) => a.name))];
  const free = names(true), away = names(false);
  const lines = [
    ...known.flatMap((a) => (a.workingOn ? [line(a.name, a.connected
      ? `${a.name} is working on ${systemName(plan, a.workingOn)}`
      : `${a.name} has left. ${systemName(plan, a.workingOn)} is kept for it${a.minutesLeft ? ` for ${a.minutesLeft} more min` : ""}`, a.workingOn)] : [])),
    free.length > 0 && line(free.join(), `${listOf(free)} ${free.length === 1 ? "is" : "are"} connected and free`),
    known.some((a) => a.connected) && away.length > 0 && line(away.join(), `${listOf(away)} ${away.length === 1 ? "isn't" : "aren't"} connected`),
  ];
  const missing = bothAgents.filter((agent) => !known.some((a) => a.connected && a.name === who(agent)));
  return el("div", { class: "stack-s" }, lines.some(Boolean) && el("ul", { class: "agents", "aria-label": "Agents" }, lines),
    missing.length === bothAgents.length && el("p", null, "No agent is connected. Start Claude or Codex in this folder. The first time, connect it here."),
    missing.length > 0 && connectButtons(ctx, missing));
}

const bothAgents = ["claude", "codex"] as const;

const connectButtons = (ctx: PanelContext, agents: readonly (typeof bothAgents)[number][]): HTMLElement => buttons(agents.map((agent) =>
  button(`Connect ${who(agent)}`, () => ctx.act({ do: "connectAgent", agent }), { small: true })));

// ---------- One mark, and every system ----------

const markWords: Record<MarkKind, { title(n: number): string; about: string; none: string; noneAbout: string }> = {
  contradicts: {
    title: (n) => count(n, "contradiction"), about: "Rules that can't both be true. Open one to choose which is right.",
    none: "No contradictions", noneAbout: "Your rules agree with each other.",
  },
  look_into: {
    title: (n) => count(n, "thing to look into", "things to look into"), about: "Questions the plan doesn't answer yet. Open one to answer it.",
    none: "Nothing to look into", noneAbout: "The plan has no open questions.",
  },
  valid: {
    title: (n) => count(n, "valid rule"), about: "Rules you checked and agreed with. Only you can mark a rule valid.",
    none: "No valid rules yet", noneAbout: "Open a system and mark the rules you agree with.",
  },
  none: {
    title: (n) => `${count(n, "rule")} not marked`, about: "Rules you haven't checked yet. Open a system to mark them.",
    none: "Every rule is marked", noneAbout: "You have looked at all of them.",
  },
};

/** The same systems the map keeps bright, or the problems themselves. */
function marked(screen: Screen, kind: MarkKind): HTMLElement {
  const { plan } = screen;
  const words = markWords[kind];
  const problems = openProblems(plan).filter((p) => p.kind === kind);
  const systems = kind === "valid" || kind === "none" ? plan.systems.filter((s) => s.status === "active").flatMap((system) => {
    const rules = system.rules.filter((r) => r.status === "active");
    const n = rules.filter((r) => markOf(plan, { system: system.id, rule: r.id }).kind === kind).length;
    return n > 0 ? [{ system, n, of: rules.length }] : [];
  }) : [];
  const total = problems.length + systems.reduce((sum, s) => sum + s.n, 0);
  return panel({ back: screen, title: total ? words.title(total) : words.none, subtitle: total ? words.about : words.noneAbout },
    group(markText[kind], [
      ...problems.map((p) => problemRow(screen, p)),
      ...systems.map(({ system, n, of }) => systemRow(screen, system, n === of ? (n === 1 ? "Its only rule" : `All ${n} rules`) : `${n} of ${count(of, "rule")}`)),
    ]));
}

function everySystem(screen: Screen): HTMLElement {
  const { plan } = screen;
  const detail = (s: System): string => {
    const numbers = problemsAbout(plan, { system: s.id }).map((p) => p.no);
    return numbers.length && s.status === "active" ? `${madeText(s)}, ${numbers.length === 1 ? "problem" : "problems"} ${listOf(numbers)}` : madeText(s);
  };
  const rows = (test: (s: System) => boolean): HTMLElement[] => plan.systems.filter(test).map((s) => systemRow(screen, s, detail(s)));
  return panel({ back: screen, title: count(plan.systems.length, "system") },
    group("In the plan", rows((s) => s.status === "active")),
    group("On hold", rows((s) => s.status === "on_hold")),
    group("Removed on purpose", rows((s) => s.status === "removed")));
}

// ---------- The whole game ----------

const gameLessons = (plan: Plan): Lesson[] => plan.lessons.filter((l) => l.appliesTo === "game");
const openWholeGame = ({ show }: Screen) => (): void => show(() => { kept.wholeGame = true; });

/** The game itself, and the rules and lessons that belong to no system. Agents read them whatever they build. */
function wholeGame(screen: Screen): HTMLElement {
  const { ctx, plan } = screen, { game } = plan;
  const lessons = gameLessons(plan);
  const edit = button("Edit", () => void editGame(ctx), { kind: "link", small: true, key: "edit the game" });
  edit.setAttribute("aria-label", "Edit the game's name and idea");
  return panel({ back: screen, title: "For the whole game", subtitle: "These count for every system. Claude and Codex read them whatever they build." },
    group("The game", [row({ lead: "gamepad-2", title: game.name, detail: game.pitch || "Nobody has written down what it is about yet." })], edit),
    group("Rules", game.rules.map((text) => gameRule(ctx, text))),
    lessons.length > 0 && section("What we learned", el("div", { class: "indent" }, lessonList(ctx, lessons))),
    group("Off limits to agents", (game.removedRules ?? []).map((rule) => removedGameRule(ctx, rule))));
}

const moreFor = (text: string): string => `more for game rule ${text}`;

function gameRule(ctx: PanelContext, text: string): HTMLElement {
  const more = iconButton("ellipsis", `More for "${short(text)}"`, () => menu(more, [
    { label: "Edit the words", icon: "pencil", onPick: () => void editGameRule(ctx, text) },
    "line",
    { label: "Remove on purpose", detail: "It stays on record, so nobody brings it back", icon: "ban", onPick: () => void removeGameRule(ctx, text) },
  ]), { key: moreFor(text) });
  return row({ lead: "globe", title: text, trail: more });
}

function removedGameRule(ctx: PanelContext, { text, at, reason }: RemovedGameRule): HTMLElement {
  const reopen = button("Reopen", () => ctx.act({ do: "reopenGameRule", text }).then(() => focusOn(moreFor(text))), { small: true, key: `reopen game rule ${text}` });
  reopen.setAttribute("aria-label", `Reopen "${short(text)}"`);
  return row({ lead: "ban", title: text, strike: true, detail: `Removed on purpose, ${shortDate(at)}. ${reason}`, trail: reopen });
}

export async function editGame(ctx: PanelContext): Promise<void> {
  const game = ctx.state().plan?.game;
  if (!game) return;
  const name = field({ label: "Name", value: game.name });
  const pitch = field({
    label: "What is it about?", value: game.pitch, multiline: true, placeholder: "Such as: hatch pets, trade them and open new islands",
    hint: "One or two sentences. Claude and Codex read them first.",
  });
  await dialog({
    title: "Edit the game", content: [name.element, pitch.element], confirm: "Save",
    run: () => {
      if (!name.value()) return refuse(name, "Give your game a name first.");
      // Only what was changed, so it can't undo an edit that arrived while this was open.
      const changed = { ...(name.value() === game.name ? {} : { name: name.value() }), ...(pitch.value() === game.pitch ? {} : { pitch: pitch.value() }) };
      return Object.keys(changed).length === 0 || ctx.act({ do: "editGame", ...changed });
    },
  });
  focusOn("edit the game");
}

async function editGameRule(ctx: PanelContext, text: string): Promise<void> {
  const words = field({ label: "How should it work?", value: text, multiline: true });
  let now = text;
  await dialog({
    title: "Edit this rule", content: words.element, confirm: "Save",
    run: async () => {
      const next = words.value();
      if (!next) return refuse(words, "Write something first.");
      if (next !== text) await ctx.act({ do: "editGameRule", text, next });
      now = next;
      return true;
    },
  });
  focusOn(moreFor(now));
}

async function removeGameRule(ctx: PanelContext, text: string): Promise<void> {
  const done = await reasonDialog({
    title: `Remove "${short(text)}"?`, text: "Claude and Codex can't suggest it again until you reopen it. They will read your reason.",
    placeholder: "Such as: it made the game too easy", confirm: "Remove it", run: (reason) => ctx.act({ do: "removeGameRule", text, reason }),
  });
  if (done) toast("Removed. You find it under Off limits to agents");
  focusOn(done ? `reopen game rule ${text}` : moreFor(text));
}

function refuse(at: Field, message: string): false {
  at.setError(message);
  at.input.focus();
  return false;
}

// ---------- A new system ----------

async function addSystem(ctx: PanelContext): Promise<void> {
  const name = field({ label: "Name", placeholder: "Such as: Pets" });
  const summary = field({ label: "What it is", placeholder: "Such as: animals that follow you and help", multiline: true });
  const why = field({ label: "Why the game needs it", multiline: true });
  const when = selectField<System["when"]>({ label: "When to make it", value: "ship", options: [{ value: "ship", label: whenText.ship }, { value: "later", label: whenText.later }] });
  let id: Id = "";
  const added = await dialog({
    title: "Add a system", text: "A system is one part of your game, such as pets, a shop or trading. You add its rules next.",
    content: [name.element, summary.element, why.element, when.element], confirm: "Add the system",
    run: () => {
      const { plan } = ctx.state();
      if (!plan) return false;
      if (!name.value()) return refuse(name, "Give it a name first.");
      // A name of only signs has no letters to compare.
      const plain = (text: string): string => normalise(text) || text.trim();
      const same = plan.systems.find((s) => plain(s.name) === plain(name.value()));
      if (same) return refuse(name, same.status === "active" ? `${same.name} is already in your plan.` : `${same.name}: ${offText(same)}. Reopen it from the map instead.`);
      id = slug(name.value(), usedIds(plan));
      return ctx.act({ do: "edit", changes: [{ type: "add_system", id, name: name.value(), summary: summary.value(), why: why.value(), when: when.value() }] });
    },
  });
  if (added) ctx.go({ at: "system", system: id });
}

// ---------- Search ----------

function results(screen: Screen, filter: MarkKind | null): HTMLElement {
  const { plan, open } = screen;
  const words = kept.query.toLowerCase().split(/\s+/).filter(Boolean);
  const has = (...texts: (string | undefined)[]): boolean => {
    const text = texts.join(" ").toLowerCase();
    return words.every((w) => text.includes(w));
  };
  const about = (p: Problem): string => p.about.map((a) => systemName(plan, a.system)).join(" ");
  // A name that matches comes before a description that does.
  const systems = plan.systems.filter((s) => has(s.name, s.summary) && (!filter || (s.status === "active" && marksOn(plan, s).has(filter))))
    .sort((a, b) => Number(has(b.name)) - Number(has(a.name)));
  const problems = openProblems(plan).filter((p) => has(p.title, p.detail, about(p), `problem ${p.no}`) && (!filter || p.kind === filter));
  const rules = plan.systems.flatMap((system) => system.rules.map((rule) => ({ system, rule, found: markOf(plan, { system: system.id, rule: rule.id }) })))
    .filter(({ system, rule, found }) => has(rule.text) && (!filter || (system.status === "active" && rule.status === "active" && found.kind === filter)));
  // The rest carry no mark, so a filter leaves them out.
  const only = <T>(items: T[], test: (item: T) => boolean): T[] => (filter ? [] : items.filter(test));
  const wires = only(plan.wires, (w) => has(wireSentence(plan, w), w.detail));
  const submissions = only(waitingSubmissions(plan), (s) => has(s.title));
  const walks = only(plan.walkthroughs, (w) => has(w.name));
  const lessons = only(plan.lessons, (l) => has(l.failed, l.why, l.instead));
  const gameRules = only([...plan.game.rules.map((text) => ({ text, off: false })), ...(plan.game.removedRules ?? []).map(({ text }) => ({ text, off: true }))], ({ text }) => has(text));
  const writing = only(plan.sections.map((section) => ({ section, lines: plainWriting(`${section.text}\n\n${section.below ?? ""}`).split("\n") })), ({ section, lines }) => has(section.title, ...lines));
  const total = [systems, problems, rules, writing, gameRules, wires, submissions, walks, lessons].reduce((sum, items) => sum + items.length, 0);

  return panel({ back: screen, title: count(total, "match", "matches"), subtitle: filter && `Only what is marked ${markText[filter]}` },
    shortGroup(screen, "Systems", systems, (s) => systemRow(screen, s, has(s.name) ? madeText(s) : s.summary)),
    shortGroup(screen, "Problems", problems, (p) => problemRow(screen, p)),
    shortGroup(screen, "Rules", rules, ({ system, rule, found }) => {
      return row({
        lead: rule.status === "active" ? mark(found.kind, found.problem?.no) : offIcon[rule.status], title: rule.text,
        detail: `${system.name}. ${rule.status === "active" ? buildText(rule).label : offText(rule)}`, dim: rule.status === "on_hold", strike: rule.status === "removed",
        onOpen: open(rule.status === "active" ? systemRoute(plan, system.id) : { at: "removed", item: { kind: "rule", system: system.id, rule: rule.id } }),
      });
    }),
    shortGroup(screen, "In your document", writing, ({ section, lines }) => row({
      lead: "book-open", title: section.title, detail: short(lines.find((line) => has(line)) ?? lines[0] ?? "", 90), onOpen: open({ at: "document", section: section.id }),
    })),
    shortGroup(screen, "Rules for the whole game", gameRules, ({ text, off }) => row({ lead: off ? offIcon.removed : "globe", title: text, strike: off, onOpen: openWholeGame(screen) })),
    shortGroup(screen, "Connections", wires, (w) => row({
      lead: "waypoints", title: wireSentence(plan, w), detail: w.status === "active" ? buildText(w).label : offText(w), dim: w.status === "on_hold", strike: w.status === "removed",
      onOpen: open(w.status === "active" ? systemRoute(plan, w.from) : { at: "removed", item: { kind: "wire", wire: w.id } }),
    })),
    shortGroup(screen, "To approve", submissions, (s) => submissionRow(screen, s)),
    shortGroup(screen, "Try it", walks, (w) => walkRow(screen, w)),
    shortGroup(screen, "Lessons", lessons, (l) => row({ lead: "lightbulb", title: l.failed, detail: `Do this instead: ${l.instead}`, onOpen: openLesson(screen, l) })),
    total === 0 && emptyState({
      icon: "search", title: "Nothing found", text: "Try fewer or shorter words.",
      action: filter && button("Search everything", () => mapView.setFilter(null), { small: true }),
    }));
}

/** The page a lesson can be read and taken out on. */
function openLesson(screen: Screen, { appliesTo }: Lesson): () => void {
  if (appliesTo === "game") return openWholeGame(screen);
  const { plan, open } = screen, { system, rule } = appliesTo;
  const off = rule !== undefined && findSystem(plan, system)?.status === "active" && (findRule(plan, appliesTo)?.status ?? "active") !== "active";
  return open(off ? { at: "removed", item: { kind: "rule", system, rule } } : systemRoute(plan, system));
}

// ---------- Over the map ----------

function search(onChange: () => void): HTMLElement {
  let composing = false;
  const { element, input } = searchField({
    label: "Find anything", value: kept.query,
    onInput: (value) => {
      kept.query = value;
      kept.wholeGame = false;
      if (!composing) onChange();
    },
  });
  // Drawing again would cut off a word that is still being put together, such as in Japanese.
  input.addEventListener("compositionstart", () => { composing = true; });
  input.addEventListener("compositionend", () => { composing = false; onChange(); });
  // Coming back to an old search, the first key starts a new one.
  input.addEventListener("focus", () => input.select());
  const place = floater("top-right", element);
  place.classList.add("map-search");
  return place;
}

/** Names the marks, and shows one kind at a time on the map and in the list. */
function legend(onChange: () => void): HTMLElement {
  const pill = (kind: MarkKind | null): HTMLElement => {
    const node = toggle({
      label: kind ? markText[kind] : "Everything", lead: kind && mark(kind), on: mapView.filter() === kind,
      onChange: () => {
        const next = mapView.filter() === kind ? null : kind;
        kept.allSystems = kept.wholeGame = false;
        mapView.setFilter(next);
        onChange();
      },
    });
    node.title = kind ? markWords[kind].about : "Show every system and everything that needs you";
    return node;
  };
  return floater("top-left", el("div", { class: "glass toolbar", role: "group", "aria-label": "Show on the map and in the list" },
    [null, "contradicts" as const, "look_into" as const, "valid" as const, "none" as const].map(pill)));
}
