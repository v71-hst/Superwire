// Old notes, sorted once: one note at a time, or a whole kind of suggestion together, then a last look at what joins the plan.

import { offLimitsAbout, sortNotes, type LeftNote } from "../../core/noteChanges";
import type { CreateView, PanelContext } from "../../shared/protocol";
import type { Id, Note, NoteMark, Plan } from "../../shared/types";
import { count, findItem, findRule, itemName, listOf, noteMarkText, offText, systemName, who } from "../text";
import { addStyles, button, callout, el, emptyState, group, icon, liveView, mark, messageOf, notice, panel, progress, row, sheet, tiles, toast, type Child } from "../ui";
import css from "./notes.css";

addStyles(css);

const MARKS = Object.keys(noteMarkText) as NoteMark[];
const NEXT_SHOWN = 5;
/** Longer notes are set as reading text instead of a headline. */
const HEADLINE = 140;

type Mode =
  | { at: "sort" }
  /** Suggestions of one kind, as they were when the person opened them: later ones have not been looked at. */
  | { at: "over"; mark: NoteMark; ids: Id[]; out: Set<Id> }
  | { at: "sorted"; mark: NoteMark };

interface Step { mark: NoteMark; before: Map<Id, NoteMark | undefined> }

/** Kept while the panel is open, so visiting another screen loses neither undo nor an answer that failed. */
interface Session {
  mode: Mode;
  /** A note the person opened out of turn, and where they go after answering it. */
  picked: { note: Id; back: Mode } | null;
  skipped: Id[];
  /** Answers shown at once, before the extension has saved them. */
  answers: Map<Id, { mark: NoteMark | null; saved: boolean }>;
  failed: Map<Id, { mark: NoteMark; message: string }>;
  history: Step[];
  finishing: boolean;
  finishError: string | null;
}

const sessions = new WeakMap<PanelContext, Session>();

function sessionOf(ctx: PanelContext): Session {
  let session = sessions.get(ctx);
  if (!session) {
    session = {
      mode: { at: "sort" }, picked: null, skipped: [], answers: new Map(), failed: new Map(), history: [], finishing: false, finishError: null,
    };
    sessions.set(ctx, session);
  }
  return session;
}

export const createNotes: CreateView = (ctx) => {
  const s = sessionOf(ctx);
  s.mode = { at: "sort" };
  s.picked = null;
  s.finishError = null;
  let changes = 0;
  let drawn = "";

  const markOf = (note: Note): NoteMark | undefined => {
    const answer = s.answers.get(note.id);
    if (answer) return answer.mark ?? undefined;
    return s.failed.has(note.id) ? undefined : note.mark;
  };

  const view = liveView(ctx, () => {
    const now = ctx.state().plan;
    if (!now || s.finishing) return null;
    for (const note of now.notes) {
      const answer = s.answers.get(note.id);
      if (answer?.saved && answer.mark === (note.mark ?? null)) s.answers.delete(note.id);
    }
    // Saving many answers sends the plan back many times. Drawing the same thing again could swallow a click.
    const next = JSON.stringify([changes, now.notes.map((note) => [note, markOf(note)]), now.systems, now.game, saving()]);
    if (next === drawn) return null;
    const picture = screen(now);
    drawn = next;
    return picture;
  });

  function redraw(): void {
    changes++;
    view.redraw();
  }

  /** Draws a new note or list from its top, and moves focus there so it is read out. */
  function show(): void {
    redraw();
    const page = view.element.querySelector<HTMLElement>(".sheet");
    const body = page?.querySelector<HTMLElement>(".sheet-body");
    if (body) body.scrollTop = 0;
    if (page && page.getBoundingClientRect().top < 0) page.scrollIntoView();
    (view.element.querySelector<HTMLElement>(".notes-text") ?? view.element.querySelector<HTMLElement>("h1"))?.focus({ preventScroll: true });
  }

  function setMode(mode: Mode): void {
    s.mode = mode;
    s.picked = null;
    show();
  }

  // ---------- Which note is next ----------

  function unsorted(notes: Note[]): Note[] {
    return notes.filter((n) => !markOf(n)).sort((a, b) => s.skipped.indexOf(a.id) - s.skipped.indexOf(b.id));
  }

  function current(notes: Note[]): Note | undefined {
    if (s.picked) return notes.find((n) => n.id === s.picked?.note);
    return s.mode.at === "sort" ? unsorted(notes)[0] : undefined;
  }

  function saving(): boolean {
    return [...s.answers.values()].some((a) => !a.saved);
  }

  // ---------- Answering ----------

  /** null takes the marks away again. */
  async function save(ids: Id[], noteMark: NoteMark | null): Promise<void> {
    const answers = new Map(ids.map((id) => [id, { mark: noteMark, saved: false }]));
    for (const [id, answer] of answers) {
      s.answers.set(id, answer);
      s.failed.delete(id);
    }
    // An answer that was undone or replaced while this ran is no longer in s.answers.
    const live = (id: Id): boolean => s.answers.get(id) === answers.get(id);
    for (const [id, answer] of answers) {
      if (!live(id)) continue;
      try {
        await ctx.act({ do: "markNote", note: id, mark: noteMark });
        if (!live(id)) continue;
        answer.saved = true;
      } catch (error) {
        const lost = ids.filter((other) => live(other) && !answers.get(other)?.saved);
        for (const other of lost) {
          s.answers.delete(other);
          if (noteMark) s.failed.set(other, { mark: noteMark, message: messageOf(error) });
          for (const step of s.history) step.before.delete(other);
        }
        s.history = s.history.filter((step) => step.before.size > 0);
        if (lost.length > 0 && !noteMark) toast(`That could not be undone. ${messageOf(error)}`, { kind: "error" });
        else if (lost.length > 0 && !view.element.isConnected) toast(`${count(lost.length, "answer")} about your old notes could not be saved. Open old notes to try again.`, { kind: "error" });
        break;
      }
    }
    redraw();
  }

  function answer(notes: Note[], noteMark: NoteMark): void {
    s.finishError = null;
    const changed = notes.filter((n) => markOf(n) !== noteMark);
    if (changed.length > 0) {
      const ids = changed.map((n) => n.id);
      s.history.push({ mark: noteMark, before: new Map(changed.map((n) => [n.id, markOf(n)])) });
      s.skipped = s.skipped.filter((id) => !ids.includes(id));
      void save(ids, noteMark);
    }
    setMode(s.picked?.back ?? { at: "sort" });
  }

  function undo(): void {
    const step = s.history.pop();
    if (!step) return;
    for (const [id, before] of step.before) void save([id], before ?? null);
    s.finishError = null;
    s.mode = { at: "sort" };
    const [only] = step.before.keys();
    s.picked = step.before.size === 1 && only !== undefined ? { note: only, back: { at: "sort" } } : null;
    show();
  }

  function skip(note: Note): void {
    if (!s.picked || !markOf(note)) s.skipped = [...s.skipped.filter((id) => id !== note.id), note.id];
    setMode(s.picked?.back ?? { at: "sort" });
  }

  function retry(): void {
    for (const noteMark of MARKS) {
      const lost = [...s.failed].filter(([, failure]) => failure.mark === noteMark).map(([id]) => id);
      if (lost.length === 0) continue;
      s.history.push({ mark: noteMark, before: new Map(lost.map((id) => [id, undefined])) });
      void save(lost, noteMark);
    }
    show();
  }

  async function finish(done: string): Promise<void> {
    s.finishing = true;
    s.finishError = null;
    try {
      await ctx.act({ do: "finishNotes" });
      sessions.delete(ctx);
      toast(done);
      ctx.go({ at: "map" });
    } catch (error) {
      s.finishing = false;
      s.finishError = messageOf(error);
      show();
    }
  }

  // ---------- Keys ----------

  function onKey(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.repeat || document.querySelector("dialog[open], .menu")) return;
    const notes = ctx.state().plan?.notes ?? [];
    const note = current(notes);
    const nested = s.picked !== null || s.mode.at !== "sort";
    const key = event.key.toLowerCase();
    const plain = !event.ctrlKey && !event.metaKey && !event.altKey;
    const onControl = document.activeElement?.matches("button, a, input, select, textarea") ?? false;
    // Some keyboards need Shift for a digit, so the key's place on the board counts too.
    const digit = /^[1-5]$/.test(event.key) ? event.key : /^Digit([1-5])$/.exec(event.code)?.[1];
    let run: (() => void) | undefined;
    if (key === "escape" && plain && nested) run = () => setMode(s.picked?.back ?? { at: "sort" });
    else if (key === "z" && !event.altKey && !event.shiftKey && s.history.length > 0 && s.mode.at !== "over") run = undo;
    else if (note && plain) {
      const chosen = digit && MARKS[Number(digit) - 1];
      const suggested = note.suggested?.mark;
      if (chosen) run = () => answer([note], chosen);
      else if (key === "enter" && suggested && !onControl) run = () => answer([note], suggested);
      else if (key === "s") run = () => skip(note);
    }
    if (!run) return;
    event.preventDefault();
    run();
  }

  // ---------- Drawing ----------

  function screen(now: Plan): Child {
    if (now.notes.length === 0) {
      return panel({ back: ctx, title: "Old notes", compact: true },
        emptyState({ icon: "notebook-pen", title: "No old notes to sort", text: "Everything SuperWire found has been put away.", action: button("Go to the map", () => ctx.go({ at: "map" })) }));
    }
    return [side(now), page(now)];
  }

  function side(now: Plan): HTMLElement {
    const total = now.notes.length;
    const nested = s.picked !== null || s.mode.at !== "sort";
    const back = nested ? { back: () => setMode(s.picked?.back ?? { at: "sort" }) } : ctx;
    const left = unsorted(now.notes);
    const node = panel({
      back, title: "Old notes", subtitle: "Say what is still true, once. Your original files stay as they are.",
      foot: el("div", { class: "stack-s" }, button("Finish later", () => ctx.go({ at: "map" }), { wide: true }),
        el("p", { class: "small muted indent" }, "Your answers are saved. Nothing joins the plan until every note is sorted and you have seen the list.")),
    },
      el("div", { class: "indent" }, progress(total - left.length, total, "sorted")),
      tally(now.notes),
      left.length > 0 && !now.notes.some((n) => n.suggested) && callout("lightbulb", "Want a head start?", "Ask Claude or Codex to sort the old notes in SuperWire. They suggest an answer for each one, and you still decide."));
    node.classList.add("notes-panel");
    return node;
  }

  function tally(notes: Note[]): Child {
    const node = group("Your answers", MARKS.map((noteMark) => {
      const n = notes.filter((note) => markOf(note) === noteMark).length;
      return row({
        lead: lead(noteMark), title: noteMarkText[noteMark], trail: el("span", { class: "notes-trail" }, n), key: `answers ${noteMark}`,
        ...(n > 0 ? { onOpen: () => setMode({ at: "sorted", mark: noteMark }) } : { dim: true }),
      });
    }));
    node?.classList.add("notes-tally");
    return node;
  }

  function page(now: Plan): HTMLElement {
    const note = current(now.notes);
    if (note) return onePage(now, note);
    if (s.mode.at === "over") return overPage(now, s.mode);
    if (s.mode.at === "sorted") return sortedPage(now.notes, s.mode.mark);
    return finishPage(now);
  }

  function onePage(now: Plan, note: Note): HTMLElement {
    const text = shownText(note);
    const before = markOf(note);
    const rest = unsorted(now.notes).filter((n) => n.id !== note.id);
    const ask = before
      ? `You said ${noteMarkText[before]}. Click another answer to change it, or press its number.`
      : `What do you say? Click one, or press its number.`;
    return sheet({ title: "The note you are sorting", hideTitle: true },
      failures(now.notes),
      el("div", { class: "notes-one" },
        el("div", { class: "notes-body" },
          el("p", { class: "small muted", title: note.source }, whereFrom(now.notes, note)),
          el("h2", { class: text.length > HEADLINE ? "notes-text prose long" : "notes-text prose", tabIndex: -1, key: `text ${note.id}`, "data-scroll": true }, text)),
        suggestion(now, note),
        el("p", { class: "small muted" }, ask),
        tiles("Your answer", MARKS.map((noteMark, i) => ({
          title: noteMarkText[noteMark], lead: lead(noteMark), hint: String(i + 1), on: noteMark === before, onPick: () => answer([note], noteMark),
        }))),
        lastAnswer(now.notes, keyed(button(before ? "Leave as it is" : "Skip for now", () => skip(note), { kind: "quiet", small: true }), "S"))),
      kinds(now.notes),
      upNext(rest));
  }

  function suggestion(now: Plan, note: Note): HTMLElement {
    const said = note.suggested;
    if (!said) {
      return el("div", { class: "group-rows notes-suggestion" }, row({ lead: "circle-dashed", title: "Nobody has suggested an answer", detail: "This one is all yours." }));
    }
    const { about } = said;
    const rule = about && findRule(now, about);
    const off = about && offLimitsAbout(now, about);
    const extra = off ? offWords(now, off) : said.mark === "valid" ? joins(now, note) : rule && `${systemName(now, about.system)} says: ${rule.text}`;
    return el("div", { class: "group-rows notes-suggestion" }, row({
      lead: lead(said.mark),
      title: `${who(said.by)} thinks this ${thinks(now, note, said.mark)}`,
      detail: [said.reason,
        extra && el("span", { class: "row-detail" }, extra)],
      trail: keyed(button("Agree", () => answer([note], said.mark), { kind: "primary" }), "Enter"),
    }));
  }

  /** What was just answered, with the way back. It keeps its place when there is nothing to undo yet. */
  function lastAnswer(notes: Note[], ...more: Child[]): HTMLElement {
    const step = s.history.at(-1);
    const [first] = step?.before.keys() ?? [];
    const what = step && (step.before.size > 1 ? count(step.before.size, "note") : `“${oneLine(notes.find((n) => n.id === first))}”`);
    return el("div", { class: "between notes-last" },
      el("p", { class: "small muted", role: "status" }, step && `${what} marked ${noteMarkText[step.mark]}`),
      step && keyed(button("Undo", undo, { kind: "quiet", small: true }), "Z"), more);
  }

  function failures(notes: Note[]): Child {
    const lost = notes.filter((n) => s.failed.has(n.id));
    const [first] = lost;
    const failure = first && s.failed.get(first.id);
    if (!first || !failure) return null;
    const what = lost.length === 1 ? `“${oneLine(first)}” is back in the list. ` : "They are back in the list. ";
    return notice("triangle-alert", `${count(lost.length, "answer")} could not be saved`, `${failure.message} ${what}Your other answers are safe.`,
      el("div", { class: "cluster" }, button(lost.length === 1 ? `Try ${noteMarkText[failure.mark]} again` : `Try all ${lost.length} again`, retry, { small: true, key: "retry" })));
  }

  function kinds(notes: Note[]): Child {
    const left = unsorted(notes);
    const buttons = MARKS.flatMap((noteMark) => {
      const ids = left.filter((n) => n.suggested?.mark === noteMark).map((n) => n.id);
      if (ids.length < 2) return [];
      const node = button(`${noteMarkText[noteMark]}, ${ids.length}`, () => setMode({ at: "over", mark: noteMark, ids, out: new Set() }), { small: true, key: `over ${noteMark}` });
      node.prepend(el("span", { "aria-hidden": true }, lead(noteMark)));
      return [node];
    });
    if (buttons.length === 0) return null;
    return el("section", { class: "stack-s notes-kinds", "aria-label": "Accept suggestions together" },
      el("h2", { class: "section-title" }, "Faster: look over one kind of suggestion, then accept it all at once"),
      el("div", { class: "cluster" }, buttons));
  }

  function upNext(rest: Note[]): Child {
    const node = group("Up next", rest.slice(0, NEXT_SHOWN).map((note) => row({
      lead: note.suggested ? lead(note.suggested.mark) : "circle-dashed", title: shownText(note), key: `next ${note.id}`,
      detail: note.suggested ? `${noteMarkText[note.suggested.mark]}: ${note.suggested.reason}` : "No suggestion",
      onOpen: () => { s.picked = { note: note.id, back: { at: "sort" } }; show(); },
    })), rest.length > NEXT_SHOWN && el("span", { class: "small muted" }, `and ${rest.length - NEXT_SHOWN} more`));
    node?.classList.add("notes-short");
    return node;
  }

  function overPage(now: Plan, mode: Extract<Mode, { at: "over" }>): HTMLElement {
    const notes = now.notes.filter((n) => mode.ids.includes(n.id) && !markOf(n) && n.suggested?.mark === mode.mark);
    const taken = notes.filter((n) => !mode.out.has(n.id));
    const agents = [...new Set(notes.map((n) => who(n.suggested?.by ?? "")))];
    const out = notes.length - taken.length;
    return sheet({ title: `${listOf(agents)} ${agents.length === 1 ? "thinks" : "think"} ${notes.length === 1 ? "this is" : `these ${notes.length} are`} ${thinkMany[mode.mark]}`, actions: button("Keep sorting one by one", () => setMode({ at: "sort" }), { small: true }) },
      el("p", { class: "muted" }, "Read them through and click any you disagree with. Those stay in your list to sort one by one."),
      el("div", { class: "group-rows" }, notes.map((note) => {
        const on = !mode.out.has(note.id);
        const node = row({
          lead: icon(on ? "circle-check" : "circle"), title: shownText(note), dim: !on, key: `over ${note.id}`,
          detail: [note.suggested?.reason, mode.mark === "valid" && el("span", { class: "row-detail" }, joins(now, note))],
          trail: el("span", { class: "notes-trail" }, on ? "Leave out" : "Left out"),
          onOpen: () => {
            if (on) mode.out.add(note.id);
            else mode.out.delete(note.id);
            redraw();
          },
        });
        node.setAttribute("role", "checkbox");
        node.setAttribute("aria-checked", String(on));
        return node;
      })),
      foot(button(taken.length === 0 ? "All left out" : `Mark ${taken.length} as ${noteMarkText[mode.mark]}`, () => answer(taken, mode.mark), { kind: "primary", disabled: taken.length === 0, key: "accept" }),
        out > 0 ? `${out} left out, still to sort` : "You can undo this"));
  }

  function sortedPage(notes: Note[], noteMark: NoteMark): HTMLElement {
    const mine = notes.filter((n) => markOf(n) === noteMark);
    return sheet({ title: `${count(mine.length, "note")} you marked ${noteMarkText[noteMark]}`, actions: button(unsorted(notes).length > 0 ? "Keep sorting" : "Go to the last step", () => setMode({ at: "sort" }), { small: true }) },
      el("p", { class: "muted" }, "Open one to read it in full or change your answer."),
      mine.length > 0 && el("div", { class: "group-rows notes-short" }, mine.map((note) => row({
        title: shownText(note), detail: whereFrom(notes, note), key: `sorted ${note.id}`,
        onOpen: () => { s.picked = { note: note.id, back: { at: "sorted", mark: noteMark } }; show(); },
      }))));
  }

  function finishPage(now: Plan): HTMLElement {
    const { rules, problems, left, away } = previewFinish(now, now.notes.map((n) => ({ ...n, mark: markOf(n) ?? "outdated" })));
    const adds = listOf([rules.length > 0 && count(rules.length, "rule"), problems.length > 0 && count(problems.length, "problem")].filter((x) => x !== false));
    const files = [...new Set(now.notes.map((n) => fileName(now.notes, n)))];
    const newRules = group(count(rules.length, "new rule"), rules.map((r) => row({ lead: lead("valid"), title: r.text, detail: r.system ? `In ${systemName(now, r.system)}` : "For the whole game" })));
    newRules?.classList.add("notes-full");
    const newProblems = group(`${count(problems.length, "problem")} to settle later, each with its own number on the map`, problems.map((n) => row({
      lead: lead(n.mark), title: shownText(n), detail: n.suggested?.about ? `${noteMarkText[n.mark]}, about ${systemName(now, n.suggested.about.system)}` : noteMarkText[n.mark],
    })));
    newProblems?.classList.add("notes-short");
    return sheet({ title: adds ? "All sorted. This is what joins your plan" : "All sorted. Nothing new joins your plan" },
      s.finishError !== null && notice("triangle-alert", "Nothing was added", `${s.finishError} Your answers are still saved.`),
      newRules, newProblems,
      group("Marked Valid, but not added", left.map(({ note, item, gameRule }) => row({
        lead: item || gameRule ? (item && findItem(now, item)?.status === "on_hold" ? "pause" : "ban") : "files", title: shownText(note),
        detail: item || gameRule ? `${offWords(now, { item, gameRule })} Reopen it first if you want this back.` : "Your plan already says this.",
        ...(item ? { onOpen: () => ctx.go({ at: "removed", item }) } : {}),
      }))),
      callout("files", "Your original files stay as they are",
        `Nothing in ${files.length > 4 ? `the ${files.length} files these came from` : listOf(files)} is edited or deleted.${away > 0 ? ` The ${count(away, "note")} you marked Already made or Out of date ${away === 1 ? "leaves" : "leave"} this list and ${away === 1 ? "changes" : "change"} nothing.` : ""}`),
      lastAnswer(now.notes),
      foot(button(adds ? `Add ${adds} to the plan` : "Put the notes away", () => finish(adds ? `${adds} added to your plan. Your original files are unchanged.` : "Your old notes are put away. Your plan and files are unchanged."), {
        kind: "primary", key: "finish", disabled: saving(), ...(saving() ? { hint: "Saving your last answers" } : {}),
      }), "To change an answer first, open it from Your answers"));
  }

  document.addEventListener("keydown", onKey, true);
  return {
    element: view.element,
    dispose() {
      document.removeEventListener("keydown", onKey, true);
      view.dispose();
    },
  };
};

// ---------- Small parts ----------

const foot = (action: HTMLElement, words: string): HTMLElement => el("div", { class: "notes-foot" }, action, el("span", { class: "small muted" }, words));

function lead(noteMark: NoteMark): Element & Node {
  if (noteMark === "done") return icon("hammer");
  return noteMark === "outdated" ? icon("archive") : mark(noteMark);
}

/** Shows the key that does the same as a button. */
function keyed(node: HTMLButtonElement, key: string): HTMLButtonElement {
  node.append(el("span", { class: "notes-key", "aria-hidden": true }, key));
  node.setAttribute("aria-keyshortcuts", key);
  return node;
}

// ---------- Words ----------

/** A to-do list's own tick box is not part of what the note says. */
const shownText = (note: Note): string => note.text.replace(/^\[[ xX]\]\s+/, "");

function oneLine(note: Note | undefined): string {
  const text = note ? shownText(note).replace(/\s+/g, " ") : "";
  return text.length > 60 ? `${text.slice(0, 57).trimEnd()}...` : text;
}

/** Only the file's name, unless two files share it. */
function fileName(notes: Note[], note: Note): string {
  const name = (path: string): string => path.split("/").at(-1) ?? path;
  const shared = notes.some((n) => n.source !== note.source && name(n.source) === name(note.source));
  return shared ? note.source : name(note.source);
}

function whereFrom(notes: Note[], note: Note): string {
  const line = note.line ? `, line ${note.line}` : "";
  return `From ${fileName(notes, note)}${line}${/^\[[xX]\]\s/.test(note.text) ? ", ticked off there" : ""}`;
}

function thinks(plan: Plan, note: Note, noteMark: NoteMark): string {
  const about = note.suggested?.about;
  switch (noteMark) {
    case "valid": return "is still valid";
    case "contradicts": return `contradicts ${about ? systemName(plan, about.system) : "your plan"}`;
    case "look_into": return "needs a closer look";
    case "done": return "is already made";
    case "outdated": return "is out of date";
  }
}

const thinkMany: Record<NoteMark, string> = {
  valid: "still valid", contradicts: "against your plan", look_into: "worth a closer look", done: "already made", outdated: "out of date",
};

// ---------- What finishing does ----------

interface Finish {
  rules: { text: string; system?: Id }[];
  problems: (Note & { mark: "contradicts" | "look_into" })[];
  /** Valid, but the plan already says it, or it matches something that is on hold or removed. */
  left: LeftNote[];
  away: number;
}

/** What finishNotes will do, worked out by the same code. */
export function previewFinish(plan: Plan, notes: Note[]): Finish {
  const { changes, left } = sortNotes({ ...plan, notes });
  return {
    left,
    rules: changes.flatMap((c) => (c.type === "add_rule" ? [{ text: c.text, system: c.system }] : c.type === "add_game_rule" ? [{ text: c.text }] : [])),
    problems: notes.flatMap((n) => (n.mark === "contradicts" || n.mark === "look_into" ? [{ ...n, mark: n.mark }] : [])),
    away: notes.filter((n) => n.mark === "done" || n.mark === "outdated").length,
  };
}

function joins(plan: Plan, note: Note): string {
  const { rules, left: [kept] } = previewFinish(plan, [{ ...note, mark: "valid" }]);
  if (kept) return kept.item || kept.gameRule ? `Will not join the plan. ${offWords(plan, kept)}` : "Your plan already says this";
  const system = rules[0]?.system;
  return system ? `Becomes a rule in ${systemName(plan, system)}` : "Becomes a rule for the whole game";
}

/** "Auto clicker: Removed on purpose, 3 Dec. Players earned coins while away." */
function offWords(plan: Plan, { item: ref, gameRule }: Pick<LeftNote, "item" | "gameRule">): string {
  const item = gameRule ? { status: "removed" as const, statusNote: gameRule } : ref && findItem(plan, ref);
  if (!item) return "";
  const reason = item.statusNote?.reason.trim() ?? "";
  return `${gameRule ? gameRule.text : ref && itemName(plan, ref)}: ${offText(item)}.${reason && ` ${/[.!?]$/.test(reason) ? reason : `${reason}.`}`}`;
}
