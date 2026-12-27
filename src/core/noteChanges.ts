// What the notes a person sorted do to the plan. Apart from notes.ts, which reads the disk, so the panel can show
// beforehand exactly what finishing will do.

import type { Change, Id, ItemRef, Note, Plan, Problem, RemovedGameRule, RuleRef } from "../shared/types";
import { normalise, slug } from "./changes";

/** A valid note that adds nothing: the plan already says it, or it is about something that is off limits. */
export interface LeftNote { note: Note; item?: ItemRef; gameRule?: RemovedGameRule }

export interface SortedNotes { changes: Change[]; left: LeftNote[] }

export const notesToChanges = (plan: Plan): Change[] => sortNotes(plan).changes;

/**
 * Turns the notes a person sorted into plan changes: a valid one becomes a rule of the system it is about,
 * or a rule for the whole game when it is about none, and a doubtful one opens a problem. Nothing already in
 * the plan is rewritten. Valid notes about something on hold or removed are left out, so an old note cannot
 * bring it back.
 */
export function sortNotes(plan: Plan): SortedNotes {
  const changes: Change[] = [];
  const left: LeftNote[] = [];
  const gameRules = new Set(plan.game.rules.map(normalise));
  const problemIds = new Set(plan.problems.map((problem) => problem.id));
  const systems = new Map(plan.systems.map((system) => [system.id, {
    texts: new Set(system.rules.map((rule) => normalise(rule.text))),
    ids: new Set(system.rules.map((rule) => rule.id)),
  }]));

  for (const note of plan.notes) {
    const text = plainText(note);
    if (note.mark === "contradicts" || note.mark === "look_into") {
      const problem = noteProblem(plan, note, text, note.mark, problemIds);
      problemIds.add(problem.id);
      changes.push(problem);
      continue;
    }
    if (note.mark !== "valid") continue;
    const key = normalise(text);
    const about = note.suggested?.about;
    const off = offLimitsText(plan, key) ?? (about && offLimitsAbout(plan, about));
    const target = about && systems.get(about.system);
    const texts = target?.texts ?? gameRules;
    if (off || !key || texts.has(key)) {
      left.push({ note, ...off });
      continue;
    }
    texts.add(key);
    if (!target) {
      changes.push({ type: "add_game_rule", text });
      continue;
    }
    const id = slug(text, target.ids);
    target.ids.add(id);
    changes.push({ type: "add_rule", system: about.system, id, text });
  }
  return { changes, left };
}

/** On one line, without the tick box a to-do list puts in front. */
const plainText = (note: Note): string => note.text.replace(/^\[[ xX]\]\s+/, "").replace(/\s+/g, " ").trim();

const TITLE_LENGTH = 80;

function noteProblem(plan: Plan, note: Note, text: string, kind: Problem["kind"], taken: Set<Id>) {
  const title = text.length > TITLE_LENGTH ? `${text.slice(0, TITLE_LENGTH - 3).trimEnd()}...` : text;
  const reason = note.suggested?.mark === kind ? note.suggested.reason.trim() : "";
  const said = title === text ? "This comes from an old note." : `An old note says: "${text}"`;
  const about = note.suggested?.about;
  const system = plan.systems.find((candidate) => candidate.id === about?.system);
  // The suggestion may be older than the plan, so a rule that is gone leaves only its system.
  const rule = system?.rules.find((candidate) => candidate.id === about?.rule);
  return {
    type: "add_problem" as const, id: slug(title, taken), kind, title, detail: reason ? `${said} ${reason}` : said,
    about: system ? [{ system: system.id, ...(rule ? { rule: rule.id } : {}) }] : [],
  };
}

// ---------- Off limits ----------

type Off = Pick<LeftNote, "item" | "gameRule">;

/** What a note is about, when that is on hold or removed. */
export function offLimitsAbout(plan: Plan, about: RuleRef): Off | undefined {
  const system = plan.systems.find((candidate) => candidate.id === about.system);
  if (!system) return undefined;
  if (system.status !== "active") return { item: { kind: "system", system: system.id } };
  const rule = system.rules.find((candidate) => candidate.id === about.rule);
  return rule && rule.status !== "active" ? { item: { kind: "rule", system: system.id, rule: rule.id } } : undefined;
}

/** Something off limits that says the same as a note, whatever system the note is about. */
function offLimitsText(plan: Plan, key: string): Off | undefined {
  if (!key) return undefined;
  for (const system of plan.systems) {
    if (system.status !== "active" && normalise(system.name) === key) return { item: { kind: "system", system: system.id } };
    for (const rule of system.rules) {
      const off = normalise(rule.text) === key && offLimitsAbout(plan, { system: system.id, rule: rule.id });
      if (off) return off;
    }
  }
  const gameRule = plan.game.removedRules?.find((rule) => normalise(rule.text) === key);
  return gameRule && { gameRule };
}
