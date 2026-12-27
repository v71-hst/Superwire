// What a change says and does, in full, for every screen that asks a person to agree to one.

import { applyChanges, systemsIn } from "../../core/changes";
import { plainWriting } from "../../core/writing";
import type { PanelContext } from "../../shared/protocol";
import type { Change, Effect, Id, ItemRef, Plan, Problem, System } from "../../shared/types";
import { capital, effectText, findItem, findRule, findSystem, itemName, listOf, offText, systemName, whenText, wireSentence } from "../text";
import { addStyles, el, quote, row, type Child } from "../ui";
import css from "./changeText.css";

addStyles(css);

/** Joins what an agent wrote into one text, with a full stop where it left one out. */
export const sentences = (...parts: (string | undefined)[]): string =>
  parts.flatMap((p) => p?.trim() || []).map((p) => (/[.!?]$/.test(p) ? p : `${p}.`)).join(" ");

/** The systems some changes are about. Empty when they are about the whole game. */
export const systemsOf = (plan: Plan, changes: Change[]): Id[] => [...systemsIn(plan, changes)];

// ---------- Off limits ----------

/** What a change touches although the person put it on hold or removed it. */
export function offLimitsRef(plan: Plan, c: Change): ItemRef | undefined {
  const refs: ItemRef[] = [
    ...(c.type === "report_build" ? ["wire" in c.target ? { kind: "wire" as const, wire: c.target.wire } : { kind: "rule" as const, ...c.target }] : []),
    ...(c.type === "edit_wire" ? [{ kind: "wire" as const, wire: c.wire }] : []),
    ...(c.type === "edit_rule" ? [{ kind: "rule" as const, system: c.system, rule: c.rule }] : []),
    ...(c.type === "add_problem" ? c.about : c.type === "add_lesson" && c.appliesTo !== "game" ? [c.appliesTo] : [])
      .flatMap((a) => (a.rule === undefined ? [] : [{ kind: "rule" as const, system: a.system, rule: a.rule }])),
    ...systemsOf(plan, [c]).map((system) => ({ kind: "system" as const, system })),
  ];
  return refs.find((ref) => (findItem(plan, ref)?.status ?? "active") !== "active");
}

/** Each thing that is off limits, with the way to the page that reopens it. */
export function offLimitsRows(ctx: PanelContext, plan: Plan, items: ItemRef[]): HTMLElement[] {
  const once = new Map(items.map((item) => [JSON.stringify(item), item]));
  return [...once.values()].map((item) => {
    const found = findItem(plan, item);
    return row({
      lead: found?.status === "removed" ? "ban" : "pause", title: itemName(plan, item), detail: found && offText(found),
      onOpen: () => ctx.go({ at: "removed", item }),
    });
  });
}

// ---------- The parts of a system or connection ----------

export type Parts = readonly (readonly [key: string, label: string])[];
export const SYSTEM_PARTS: Parts = [["name", "Name"], ["summary", "What it is"], ["why", "Why it's in the game"], ["when", "When"], ["icon", "Icon"]];
export const WIRE_PARTS: Parts = [["effect", "What it does"], ["label", "Words on the map"], ["detail", "Explanation"]];

export const SECTION_PARTS: Parts = [["title", "Title"], ["text", "Writing"], ["below", "Writing under the rules"]];

/** A stored value in the person's words. */
export function partText(key: string, value: string): string {
  if (value === "") return "Nothing";
  if (key === "text" || key === "below") return plainWriting(value);
  if (key === "when") return whenText[value as System["when"]] ?? value;
  return key === "effect" ? effectText[value as Effect] ?? value : value;
}

// ---------- Changes in words ----------

export interface ChangeWords {
  what: string;
  text: string;
  /** The words it replaces. */
  was?: string;
  /** Everything else that would be saved, or that follows from it. */
  notes: string[];
}

/** One change as the plan will read afterwards. It leaves nothing out, because the person answers for all of it. */
export function describeChange(plan: Plan, change: Change): ChangeWords {
  const name = (id: Id): string => systemName(plan, id);
  switch (change.type) {
    case "add_system": return { what: "New system", text: change.name, notes: [change.summary, change.why, `When: ${whenText[change.when]}`].filter(Boolean) };
    case "edit_system": return edited(name(change.system), SYSTEM_PARTS, findSystem(plan, change.system), change);
    case "add_rule": return { what: `New rule for ${name(change.system)}`, text: change.text, notes: [] };
    case "edit_rule": {
      const rule = findRule(plan, change);
      return {
        what: `${name(change.system)} will say`, text: change.text, ...(rule ? { was: rule.text } : {}),
        notes: rule?.build === "proven" ? ["It was already tested, so it will need testing again."] : [],
      };
    }
    case "add_idea": return { what: `New idea for ${name(change.system)}`, text: change.text, notes: [] };
    case "add_wire": return { what: "New connection", text: wireSentence(plan, change), notes: [sentences(`Effect: ${effectText[change.effect]}`, change.detail)] };
    case "edit_wire": {
      const wire = plan.wires.find((w) => w.id === change.wire);
      return edited(wire ? `"${wireSentence(plan, wire)}"` : "A connection", WIRE_PARTS, wire, change);
    }
    case "add_lesson": {
      const { appliesTo } = change;
      const rule = appliesTo === "game" ? undefined : findRule(plan, appliesTo);
      return {
        what: `New lesson for ${appliesTo === "game" ? "the whole game" : name(appliesTo.system)}`, text: change.instead,
        notes: [rule && `About the rule "${rule.text}"`, sentences(change.failed, change.why)].filter((note) => note !== undefined),
      };
    }
    case "add_game_rule": return { what: "New rule for the whole game", text: change.text, notes: [] };
    case "add_problem": {
      const about = listOf([...new Set(change.about.map((a) => name(a.system)))]);
      return { what: `New ${change.kind === "contradicts" ? "contradiction" : "question"} to settle${about && `, about ${about}`}`, text: change.title, notes: [change.detail].filter(Boolean) };
    }
    case "add_walkthrough": return { what: "New walkthrough", text: change.name, notes: change.steps.map((step, i) => `${i + 1}. ${name(step.system)}: ${step.what}`) };
    case "set_handoff": return { what: `Note for whoever builds ${name(change.system)} next`, text: change.text, notes: [] };
    case "add_section": return {
      what: `New section in your document${change.system ? `, about ${name(change.system)}` : ""}`, text: change.title,
      notes: [change.text, change.below ?? ""].map((text) => partText("text", text)).filter((text) => text !== "Nothing"),
    };
    case "edit_section": {
      const section = plan.sections.find((s) => s.id === change.section);
      return edited(section ? `"${section.title}" in your document` : "A section of your document", SECTION_PARTS, section, change);
    }
    // Refused inside answers, but still part of the type.
    case "report_build": return { what: "Build state", text: change.build === "not_made" ? "Not made" : "Connected", notes: [] };
  }
}

function edited(name: string, parts: Parts, item: object | undefined, change: Change): ChangeWords {
  const old = (item ?? {}) as Record<string, string | undefined>, next = change as unknown as Record<string, string | undefined>;
  const given = parts.filter(([key]) => next[key] !== undefined);
  const differs = given.filter(([key]) => next[key] !== (old[key] ?? ""));
  const shown = (differs.length > 0 ? differs : given).map(([key, label]) => ({ label, now: partText(key, next[key] ?? ""), was: partText(key, old[key] ?? "") }));
  const [only] = shown;
  if (only && shown.length === 1) return { what: `${name}. ${only.label}`, text: only.now, was: only.was, notes: [] };
  return { what: name, text: shown.map((part) => `${part.label}: ${part.now}`).join("\n"), notes: shown.map((part) => `${part.label} was "${part.was}"`) };
}

/** Some changes under each other, each read against the plan as the ones before it leave it. */
export function changeTexts(plan: Plan, changes: Change[]): HTMLElement[] {
  const draft = structuredClone({ ...plan, submissions: [], notes: [], layout: {} });
  const small = (text: string): HTMLElement => el("p", { class: "small muted prose" }, text);
  return changes.map((change) => {
    const { what, text, was, notes } = describeChange(draft, change);
    const off = offLimitsRef(draft, change), item = off && findItem(draft, off);
    const node = el("div", { class: "change-text" }, quote(capital(what), text), was !== undefined && small(`Instead of "${was}"`), notes.map(small),
      off && item && small(sentences(`"${itemName(draft, off)}" is off limits`, offText(item), item.statusNote?.reason)),
      change.type === "add_problem" && answers(draft, change.options ?? []));
    try {
      applyChanges(draft, [change], { by: "human", at: "" });
    } catch {
      // It no longer fits the plan. Saving it is refused with a reason, and the others can still be read.
    }
    return node;
  });
}

/** Every answer an agent wrote for a problem, with all it would change, so none of it is new when one is picked. */
export function answers(plan: Plan, options: Problem["options"]): Child {
  return options.length > 0 && el("div", { class: "change-answers" },
    el("p", { class: "small muted" }, options.length === 1 ? "Possible answer" : "Possible answers"),
    el("ul", null, options.map((option) => el("li", null,
      el("div", { class: "strong prose" }, option.label), option.result && el("p", { class: "small muted prose" }, option.result),
      option.changes.length > 0 ? changeTexts(plan, option.changes) : el("p", { class: "small muted" }, "Changes nothing in your plan.")))));
}
