// The menu behind the mark at the start of every rule, and the two questions it can ask.

import type { PanelContext } from "../../shared/protocol";
import type { Plan, Problem, Rule, RuleRef, System } from "../../shared/types";
import { findRule, findSystem, markOf, openProblems, shortDate, systemName } from "../text";
import { button, el, field, icon, mark, menu, messageOf, popover, replaceKeeping, row, searchField, toast, type Child, type MenuItem } from "../ui";

type Marked = Required<RuleRef>;

/** Rules drawn at once in the list. The rest are found by typing. */
const SHOWN = 40;

/** Cuts long plan text for a title or a tooltip. */
export function short(text: string, length = 60): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= length ? line : `${line.slice(0, length - 1).trimEnd()}…`;
}

export const markKey = (rule: string): string => `mark of ${rule}`;

/** Focus the control with this key again after a dialog, because the screen has been drawn anew since. */
export function focusOn(key: string): void {
  document.querySelector<HTMLElement>(`.screens [data-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
}

/** Valid, Contradicts, Look into and Clear, next to the mark that was clicked. */
export function openMarkMenu(ctx: PanelContext, anchor: HTMLElement, ref: Marked): void {
  const { plan } = ctx.state();
  const rule = plan && findRule(plan, ref);
  if (!plan || !rule) return;
  const { problem } = markOf(plan, ref);
  const settleFirst = problem && `Settle problem ${problem.no} first`;
  const setValid = (valid: "valid" | null) => () => ctx.act({ do: "mark", ref, mark: valid });

  const items: (MenuItem | "line")[] = [
    ...(problem ? [
      { label: `Settle problem ${problem.no}`, detail: short(problem.title, 100), icon: mark(problem.kind, problem.no), more: true, onPick: () => ctx.go({ at: "problem", problem: problem.id }) },
      "line" as const,
    ] : []),
    {
      label: "Valid", icon: mark("valid"), disabled: Boolean(problem ?? rule.valid), onPick: setValid("valid"),
      detail: settleFirst ?? (rule.valid ? `You said so on ${shortDate(rule.valid.at)}` : "This is right, build it like this"),
    },
    { label: "Contradicts", detail: "It clashes with another rule", icon: mark("contradicts"), more: true, onPick: () => askWhichRule(ctx, anchor, ref) },
    { label: "Look into", detail: "Something is missing or unsure", icon: mark("look_into"), more: true, onPick: () => askQuestion(ctx, anchor, ref) },
    {
      label: "Clear", icon: mark("none"), disabled: Boolean(problem ?? !rule.valid), onPick: setValid(null),
      detail: settleFirst ?? (rule.valid ? "Back to not marked" : "Nobody has marked it yet"),
    },
  ];
  menu(anchor, items, "Claude and Codex can suggest a mark. Only you can say something is valid.");
  startAt(anchor, ref);
}

/** The kit lines floating boxes up with the right edge of what opened them. A mark sits at the start of its row, so these start there. */
function startAt(anchor: HTMLElement, ref: Marked): void {
  const box = document.querySelector<HTMLElement>(".menu:popover-open");
  const from = anchor.isConnected ? anchor : document.querySelector<HTMLElement>(`[data-key="${CSS.escape(markKey(ref.rule))}"]`);
  if (!box || !from) return;
  box.style.left = `${Math.max(12, Math.min(from.getBoundingClientRect().left, innerWidth - 12 - box.offsetWidth))}px`;
}

// ---------- Contradicts ----------

interface OtherRule { system: System; rule: Rule; problem?: Problem }

function askWhichRule(ctx: PanelContext, anchor: HTMLElement, ref: Marked): void {
  const { plan } = ctx.state();
  if (!plan) return;
  const others = otherRules(plan, ref);
  const list = el("div", { class: "mark-rules", "data-scroll": true, key: "rules to clash with" });
  const search = searchField({ label: "Find a rule", onInput: (text) => draw(text) });
  const failed = failure();
  const pick = async (other: OtherRule): Promise<void> => {
    if (other.problem) {
      close();
      return ctx.go({ at: "problem", problem: other.problem.id });
    }
    await open(ctx, ref, contradiction(plan, ref, other), list, failed, () => close());
  };
  const draw = (text: string): void => {
    const words = text.toLowerCase().split(/\s+/).filter(Boolean);
    const found = others.filter(({ system, rule }) => {
      const all = `${rule.text} ${system.name}`.toLowerCase();
      return words.every((word) => all.includes(word));
    });
    replaceKeeping(list, found.length > 0
      ? el("div", { class: "group-rows" }, found.slice(0, SHOWN).map((other) => row({
        lead: other.problem ? mark(other.problem.kind, other.problem.no) : other.system.icon ?? "box",
        title: other.rule.text, detail: other.problem ? `${other.system.name}, already problem ${other.problem.no}` : other.system.name,
        key: `clash ${other.system.id} ${other.rule.id}`, onOpen: () => void pick(other),
      })))
      : el("p", { class: "small muted" }, others.length === 0 ? "There is no other rule in the plan yet." : `No rule says "${short(text)}". Try one word from it, or the name of its system.`),
    found.length > SHOWN && el("p", { class: "small muted" }, `And ${found.length - SHOWN} more. Type a word to find them.`));
    list.scrollTop = 0;
  };
  draw("");

  const content = el("div", { class: "mark-ask stack" }, el("h2", { class: "sheet-title" }, "Which rule does it clash with?"),
    search.element, list, failed.element,
    el("p", { class: "small muted" }, "The clash gets a number on the map. Claude and Codex are told not to build either rule until you settle it."));
  content.addEventListener("keydown", (event) => moveThrough(event, search.input, list));
  const close = ask(anchor, ref, "Which rule does it clash with?", content);
}

/** Every rule it could clash with: its own system first, then connected systems, then the rest. */
function otherRules(plan: Plan, ref: Marked): OtherRule[] {
  const near = new Set(plan.wires.filter((w) => w.status === "active" && (w.from === ref.system || w.to === ref.system)).flatMap((w) => [w.from, w.to]));
  const rank = (system: System): number => (system.id === ref.system ? 0 : near.has(system.id) ? 1 : 2);
  const has = (problem: Problem, system: string, rule: string): boolean => problem.about.some((a) => a.system === system && a.rule === rule);
  const clashes = openProblems(plan).filter((p) => p.kind === "contradicts" && has(p, ref.system, ref.rule));
  return plan.systems.filter((s) => s.status === "active").sort((a, b) => rank(a) - rank(b))
    .flatMap((system) => system.rules.filter((r) => r.status === "active" && !(system.id === ref.system && r.id === ref.rule)).map((rule) => {
      const problem = clashes.find((p) => has(p, system.id, rule.id));
      return { system, rule, ...(problem ? { problem } : {}) };
    }));
}

/** Up and Down go between the search and the rules, as in any list with a search on top. */
function moveThrough(event: KeyboardEvent, search: HTMLElement, list: HTMLElement): void {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const stops = [search, ...list.querySelectorAll<HTMLElement>("button")];
  const at = stops.indexOf(document.activeElement as HTMLElement);
  event.preventDefault();
  stops[Math.max(0, Math.min(stops.length - 1, at + (event.key === "ArrowDown" ? 1 : -1)))]?.focus();
}

type NewProblem = Pick<Problem, "kind" | "title" | "detail" | "about">;

function contradiction(plan: Plan, ref: Marked, { system, rule }: OtherRule): NewProblem {
  const text = findRule(plan, ref)?.text ?? ref.rule;
  const mine = systemName(plan, ref.system);
  return {
    kind: "contradicts",
    title: `"${short(text, 48)}" or "${short(rule.text, 48)}"?`,
    detail: system.id === ref.system ? `${mine} says both "${text}" and "${rule.text}".` : `${mine} says "${text}", but ${system.name} says "${rule.text}".`,
    about: [{ ...ref }, { system: system.id, rule: rule.id }],
  };
}

// ---------- Look into ----------

function askQuestion(ctx: PanelContext, anchor: HTMLElement, ref: Marked): void {
  const { plan } = ctx.state();
  const system = plan && findSystem(plan, ref.system), rule = plan && findRule(plan, ref);
  if (!system || !rule) return;
  const question = field({ label: "What is the question?", placeholder: "Such as: what happens when it's full?", multiline: true });
  const failed = failure();
  const submit = async (): Promise<void> => {
    const text = question.value();
    if (!text) {
      question.setError("Write the question first, so you remember what to decide.");
      return question.input.focus();
    }
    if (send.getAttribute("aria-busy") === "true") return;
    send.setAttribute("aria-busy", "true");
    const title = short(text, 90);
    await open(ctx, ref, {
      kind: "look_into", title, about: [{ ...ref }],
      detail: `${title === text ? "" : `${text}\n\n`}This is about the rule "${rule.text}" in ${system.name}.`,
    }, form, failed, () => close());
    send.removeAttribute("aria-busy");
  };
  const send = button("Add the question", null, { kind: "primary", wide: true, submit: true });
  const form = el("form", {
    class: "mark-ask stack", onsubmit: (event: SubmitEvent) => { event.preventDefault(); void submit(); },
    // A question is one thought, so Enter sends it. Shift and Enter starts a new line.
    onkeydown: (event: KeyboardEvent) => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.target !== question.input) return;
      event.preventDefault();
      void submit();
    },
  }, question.element, failed.element, send,
  el("p", { class: "small muted" }, "It gets a number on the map and waits for your answer."));
  const close = ask(anchor, ref, "What is the question?", form);
}

// ---------- Shared ----------

function ask(anchor: HTMLElement, ref: Marked, label: string, content: HTMLElement): () => void {
  const close = popover(anchor, label, content);
  startAt(anchor, ref);
  return close;
}

interface Failure { element: HTMLElement; show(message: string | null): void }

function failure(): Failure {
  const element = el("div", { class: "field-error", role: "alert", hidden: true });
  return {
    element,
    show(message) {
      element.hidden = message === null;
      replaceKeeping(element, message !== null && ([icon("circle-alert", "small"), el("span", null, message)] satisfies Child[]));
    },
  };
}

/** Opens the numbered problem. When it is refused the box stays, so nothing has to be chosen or typed again. */
async function open(ctx: PanelContext, ref: Marked, input: NewProblem, box: HTMLElement, failed: Failure, close: () => void): Promise<void> {
  if (box.inert) return;
  const focused = document.activeElement;
  failed.show(null);
  box.inert = true;
  try {
    await ctx.act({ do: "openProblem", input });
  } catch (error) {
    box.inert = false;
    if (box.isConnected) {
      failed.show(messageOf(error));
      if (focused instanceof HTMLElement) focused.focus();
    } else toast(messageOf(error), { kind: "error" });
    return;
  }
  close();
  focusOn(markKey(ref.rule));
  const { plan } = ctx.state();
  const made = plan && openProblems(plan).filter((p) => p.title === input.title).at(-1);
  if (made) toast(`Added as problem ${made.no}`, { action: { label: "Open it", onClick: () => ctx.go({ at: "problem", problem: made.id }) } });
  else toast("Added to the problems on the map");
}
