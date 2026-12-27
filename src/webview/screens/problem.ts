import { validateChanges } from "../../core/changes";
import type { CreateView, PanelContext, Route } from "../../shared/protocol";
import { SuperWireError, type Change, type Id, type ItemRef, type Plan, type Problem, type Rule, type RuleRef, type System, type Wire } from "../../shared/types";
import {
  findRule, findSystem, listOf, markText, nextStop, offText, openProblems, problemSubtitle, routeExists, systemName, systemRoute, who,
} from "../text";
import {
  addStyles, button, card, choices, el, field, group, icon, liveView, mark, messageOf, notice, panel, row, section, toast, type Child, type Field,
} from "../ui";
import { changeTexts, offLimitsRef, offLimitsRows } from "./changeText";
import css from "./problem.css";

addStyles(css);

/** One contradiction or question: what each side says, the possible answers and what they change, then the next problem. */
export const createProblem: CreateView = (ctx) => {
  const here = ctx.route();
  const id: Id = here.at === "problem" ? here.problem : "";
  /** An index into the problem's options, or the person's own answer. */
  let picked: number | "own" | null = null;
  /** The person's own rule, kept while they look at other answers. */
  let written: string | null = null;
  let failed: string | null = null;

  const view = liveView(ctx, () => {
    const { plan } = ctx.state();
    const problem = plan && openProblems(plan).find((p) => p.id === id);
    if (!plan || !problem) return null;
    const { options } = problem;
    const option = typeof picked === "number" ? options[picked] : undefined;
    const looseEnds = looseWires(plan, problem);
    const own = (options.length === 0 && !looseEnds) || picked === "own" ? ownField(plan, problem, written, (text) => { written = text; }) : null;

    const blocked = option ? offLimitsIn(plan, option.changes) : null;

    const solve = async (work: () => Promise<unknown>): Promise<void> => {
      try {
        await work();
      } catch (error) {
        // Without the problem there is no screen left to show the notice on, so the button shows a toast.
        const now = ctx.state().plan;
        if (!now || !routeExists(now, here)) throw error;
        failed = messageOf(error);
        view.redraw();
        showAnswer();
        return;
      }
      toast(`Problem ${problem.no} is settled`);
      // Someone who has already opened something else stays there.
      const now = ctx.route();
      if (now.at === "problem" && now.problem === id) ctx.go(nextStop(ctx.state().plan ?? plan, here));
    };

    const settle = (answer: number | string | null): Promise<void> => solve(() => ctx.act({ do: "settle", problem: id, answer }));
    /** The design checks settle the problem by themselves once nothing leads there. */
    const cutLoose = ({ target, wires }: LooseEnds): Promise<void> => solve(async () => {
      const reason = `${target.name} ${target.status === "on_hold" ? "is on hold" : "was removed"}${target.statusNote ? `: ${target.statusNote.reason}` : ""}`;
      for (const { id: wire } of wires) await ctx.act({ do: "setStatus", item: { kind: "wire", wire }, status: target.status, reason });
    });

    // The top of the panel does not scroll, so a long explanation would push the answers out of a low tab.
    const longDetail = problem.detail.length > 200;
    const question = problem.kind === "contradicts" ? "Which one is right?" : "What should happen?";
    const pickedAnswer = async (): Promise<void> => {
      if (own) return ownIsReady(plan, problem, own) ? settle(own.value()) : undefined;
      if (option) await settle(options.indexOf(option));
    };
    const label = own ? ownAction(plan, problem) : option ? actionFor(plan, option.changes) : "Pick an answer first";
    return panel(
      {
        back: ctx, title: problem.title, subtitle: longDetail ? undefined : problem.detail, foot: whatIsNext(ctx, plan, here),
        mark: el("div", { class: "clash-kind" }, mark(problem.kind, problem.no),
          el("span", { class: `strong ${problem.kind}` }, markText[problem.kind]),
          el("span", { class: "small muted" }, `Found by ${who(problem.source)}`)),
      },
      longDetail && el("p", { class: "indent muted prose" }, problem.detail),
      sides(ctx, plan, problem),
      options.length > 0 && choices({
        label: question, value: option ? options.indexOf(option) : picked === "own" ? options.length : null,
        items: [...options.map((o) => ({ title: o.label, detail: o.result })), { title: "Write my own answer", detail: ownResult(plan, problem), icon: "pencil" }],
        onChange: (index) => pick(index === options.length ? "own" : index),
      }),
      option && section("What changes in your plan", card(option.changes.length > 0
        ? changeTexts(plan, option.changes)
        : el("p", { class: "muted" }, "Nothing. The problem is only marked as settled."))),
      el("div", { class: "stack clash-answer" },
        own?.element,
        blocked && notice("lock", "This answer can't be used now", "It changes or brings back something you put on hold or removed. Reopen that first, or give another answer."),
        blocked && group("In the way", offLimitsRows(ctx, plan, blocked)),
        failed !== null && notice("triangle-alert", "Nothing was changed", failed),
        looseEnds ? [
          button(looseEnds.label, () => cutLoose(looseEnds), { kind: "primary", wide: true, key: "settle" }),
          button(`See why ${looseEnds.target.name} is out, or reopen it`, () => ctx.go(systemRoute(plan, looseEnds.target.id)), { wide: true, key: "reopen" }),
        ] : button(label, pickedAnswer, { kind: "primary", wide: true, disabled: (!own && !option) || blocked !== null, key: "settle" }),
        el("div", { class: "stack-s" },
          button("Settle it and change nothing", () => settle(null), { wide: true, key: "change nothing" }),
          el("p", { class: "indent small muted prose" }, "For when nothing is wrong, or this was raised by mistake. Your rules keep their words, marks and tests.")),
        !looseEnds && otherWayOut(plan, problem)),
    );
  });

  function pick(answer: number | "own"): void {
    // Arrow keys move through the answers, so only a click may take the focus into the text.
    const byKeyboard = document.activeElement?.matches(":focus-visible") ?? false;
    picked = answer;
    failed = null;
    view.redraw();
    const text = view.element.querySelector("textarea");
    if (text && !byKeyboard) {
      text.focus({ preventScroll: true });
      text.setSelectionRange(text.value.length, text.value.length);
    }
    showAnswer();
  }

  /** Brings what the answer does, and its button, into view on a small screen. */
  function showAnswer(): void {
    view.element.querySelector(".clash-answer")?.scrollIntoView({ block: "nearest" });
  }

  return view;
};

// ---------- What clashes ----------

/** Each rule the problem is about, quoted under its system's name. Each one opens its system. */
function sides(ctx: PanelContext, plan: Plan, problem: Problem): HTMLElement | null {
  const quoted = problem.about.flatMap((ref) => {
    const rule = findRule(plan, ref);
    return rule ? [{ ref, rule }] : [];
  });
  const others = [...new Set(problem.about.map((a) => a.system))].filter((id) => !quoted.some((q) => q.ref.system === id));
  if (quoted.length + others.length === 0) return null;
  return el("div", { class: "group-rows clash-sides" },
    quoted.map(({ ref, rule }) => side(ctx, plan, ref.system, rule)),
    others.map((id) => side(ctx, plan, id)));
}

function side(ctx: PanelContext, plan: Plan, system: Id, rule?: Rule): HTMLElement {
  const known = findSystem(plan, system), name = systemName(plan, system);
  const off = rule && offText(rule);
  return el("button", { type: "button", class: "row", key: `side ${system} ${rule?.id ?? ""}`, title: `Open ${name}`, onclick: () => ctx.go(systemRoute(plan, system)) },
    el("span", { class: "row-lead" }, icon(known?.icon ?? "box")),
    rule
      ? el("span", { class: "row-text" }, el("span", { class: "row-detail" }, `${name} says`), el("span", { class: "row-title" }, rule.text), off && el("span", { class: "row-detail" }, off))
      : el("span", { class: "row-text" }, el("span", { class: "row-title" }, name), el("span", { class: "row-detail" }, known?.summary)),
    icon("chevron-right", "small"));
}

// ---------- Connections to something that was taken out ----------

interface LooseEnds { target: System; wires: Wire[]; label: string }

/** What still leads to a system on hold or removed, when that is the whole problem. A new rule would not solve it. */
function looseWires(plan: Plan, problem: Problem): LooseEnds | null {
  const target = problem.options.length === 0 && problem.key?.startsWith("off-limits:") && findSystem(plan, problem.key.split(":")[1] ?? "");
  if (!target || target.status === "active") return null;
  const wires = plan.wires.filter((w) => w.to === target.id && w.status === "active" && findSystem(plan, w.from)?.status === "active");
  if (wires.length === 0) return null;
  const them = wires.length === 1 ? "the connection" : `the ${wires.length} connections`;
  return { target, wires, label: target.status === "on_hold" ? `Put ${them} on hold too` : `Take ${them} out` };
}

// ---------- The person's own answer ----------

/** The rule their own text replaces: the first one the problem is about, as humanApi.settle does it. */
function replacedRule(plan: Plan, problem: Problem): { ref: RuleRef; rule: Rule } | null {
  for (const ref of problem.about) {
    const rule = findRule(plan, ref);
    if (rule) return { ref, rule };
  }
  return null;
}

function ownField(plan: Plan, problem: Problem, written: string | null, onInput: (text: string) => void): Field {
  const replaced = replacedRule(plan, problem), first = problem.about[0];
  const name = first && systemName(plan, first.system);
  const own = field({
    label: replaced ? `What ${systemName(plan, replaced.ref.system)} should say` : name ? `New rule for ${name}` : "New rule for the whole game",
    // Starting from the rule keeps the parts of it that were right.
    value: replaced?.rule.text ?? "",
    hint: replaced ? ["Add your answer to this rule, or write a new one. It replaces the rule you have now.", retest(replaced.rule)].filter(Boolean).join(" ") : "This adds a rule. The ones you have stay the same.",
    multiline: true, onInput, key: "own answer",
  });
  if (written !== null) own.input.value = written;
  return own;
}

function ownIsReady(plan: Plan, problem: Problem, own: Field): boolean {
  const message = own.value() === "" ? "Write the rule first."
    : own.value() === replacedRule(plan, problem)?.rule.text ? "This is the rule you have now. Change it, or settle this without a change below."
      : null;
  own.setError(message);
  if (message !== null) own.input.focus();
  return message === null;
}

function ownAction(plan: Plan, problem: Problem): string {
  const replaced = replacedRule(plan, problem), first = problem.about[0];
  if (replaced) return `Change the rule for ${systemName(plan, replaced.ref.system)}`;
  return first ? `Add this rule to ${systemName(plan, first.system)}` : "Add this rule to the game";
}

/** The same, for the choice that opens the field. */
function ownResult(plan: Plan, problem: Problem): string {
  const replaced = replacedRule(plan, problem), first = problem.about[0];
  if (replaced) return `Replaces the rule for ${systemName(plan, replaced.ref.system)}`;
  return first ? `Adds a rule to ${systemName(plan, first.system)}` : "Adds a rule to the game";
}

/** Changing the plan can solve a problem too, and is the only good way when no answer was suggested. */
function otherWayOut(plan: Plan, problem: Problem): HTMLElement | null {
  if (problem.source !== "check" || problem.options.length > 0 || problem.about.length === 0) return null;
  const names = [...new Set(problem.about.map((a) => systemName(plan, a.system)))];
  return el("p", { class: "indent small muted prose" }, `Or open ${listOf(names).replace(/ and ([^,]*)$/, " or $1")} above and change it there. This problem goes away once the plan fits together.`);
}

// ---------- What an answer changes ----------

/** Says what the button will do. */
function actionFor(plan: Plan, changes: Change[]): string {
  const [only] = changes;
  if (!only) return "Settle this problem";
  if (changes.length > 1) return `Make these ${changes.length} changes`;
  if (only.type === "edit_rule") return `Change the rule for ${systemName(plan, only.system)}`;
  if (only.type === "add_rule") return `Add this rule to ${systemName(plan, only.system)}`;
  return "Make this change";
}

/** What an answer would reach although it is on hold or removed, or null when it reaches nothing like that. Agents write answers, so picking one may not get around rule 4. */
function offLimitsIn(plan: Plan, changes: Change[]): ItemRef[] | null {
  try {
    if (changes.length > 0) validateChanges(plan, changes, "agent");
    return null;
  } catch (error) {
    // Anything else that no longer fits is refused with a reason when it is saved.
    if (!(error instanceof SuperWireError) || error.code !== "off_limits") return null;
  }
  return changes.flatMap((change) => offLimitsRef(plan, change) ?? []);
}

const retest = (rule: Rule): string | null => (rule.build === "proven" ? "It was already tested, so it will need testing again." : null);

// ---------- Where to go next ----------

/** The same place settling leads to, so nothing about the next step is a surprise. */
function whatIsNext(ctx: PanelContext, plan: Plan, here: Route): Child {
  const to = nextStop(plan, here);
  const open = (): void => ctx.go(to);
  if (to.at === "problem") {
    const next = openProblems(plan).find((p) => p.id === to.problem);
    return next && group("Next", [row({ lead: mark(next.kind, next.no), title: next.title, detail: `${markText[next.kind]}: ${problemSubtitle(plan, next)}`, onOpen: open })]);
  }
  if (to.at === "submission") {
    const next = plan.submissions.find((s) => s.id === to.submission);
    return next && group("Next", [row({ lead: "inbox", title: next.title, detail: "Waiting for your OK", onOpen: open })]);
  }
  return el("p", { class: "indent small muted" }, "This is the last one. After it you go back to the map.");
}
