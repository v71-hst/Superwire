// Everything only a person can do. The panel receives this; src/mcp must never import it.

import { addSection, applyChanges, forgetRemoved, getSection, newSectionId, normalise, offLimits, readReplaced, slug, systemsIn, validateChanges } from "./changes";
import { FIRST_TITLE } from "./importDocument";
import { placeSystems, type Places } from "./layout";
import { notesToChanges } from "./noteChanges";
import { formatWriting } from "./writing";
import {
  type Change, type DocSection, type Game, type HumanApi, type Id, type Iso, type ItemRef, type Plan, type Rule, type RuleRef, type SectionWords, type Store, type Submission,
  type System, type Trackable, type Wire, SuperWireError,
} from "../shared/types";

const HUMAN = "human";
/** Saved with a problem the person closed without changing anything. */
const FINE = "Fine as it is";

export function createHumanApi(deps: { store: Store; now?: () => Date }): HumanApi {
  const { store } = deps;
  const at = () => (deps.now?.() ?? new Date()).toISOString();

  const applyAsHuman = (draft: Plan, changes: Change[]) => {
    if (changes.length === 0) return;
    validateChanges(draft, changes, "human");
    applyChanges(draft, changes, { by: HUMAN, at: at() });
  };

  /**
   * Picking an answer is a person's choice, but its changes were written earlier, before whatever is off limits by now.
   * What they add stays signed by whoever wrote it.
   */
  const applyAnswer = (draft: Plan, changes: Change[], by: string) => {
    if (changes.length === 0) return;
    try {
      validateChanges(draft, changes, "agent");
      applyChanges(draft, changes, { by, at: at() });
    } catch (error) {
      if (!(error instanceof SuperWireError) || error.code !== "off_limits") throw error;
      // The rest of the message is meant for an agent.
      const reason = error.message.replace(/^Change \d+ \(\w+\): /, "").replace(/ Leave it (alone|out)\. Only a person can reopen it\.$/, "");
      throw new SuperWireError("off_limits", `This answer would change something you put on hold or removed, so nothing was settled. ${reason} Pick another answer, write your own rule, or reopen it first.`);
    }
  };

  /**
   * For updates that can add systems or wires, or move a card. Every card without a saved place then gets the one the
   * map shows it at, so it stays there however the plan grows.
   */
  const updateAndPlace = async (mutate: (draft: Plan) => void): Promise<void> => {
    let before: Places = new Map();
    await store.update((draft) => {
      before = placeSystems(draft);
      mutate(draft);
    });
    // On its own and allowed to fail, because a layout.json edited outside must not stop the plan from being saved.
    await store.update((draft) => {
      for (const [id, place] of placeSystems(draft, before)) if (!Object.hasOwn(draft.layout, id)) draft.layout[id] = place;
    }).catch(() => undefined);
  };

  /** Puts whole sections at the end of the document. */
  const addSections = (draft: Plan, sections: (Pick<DocSection, "title" | "text"> & { system?: Id })[]) => {
    for (const section of sections) {
      const last = draft.sections.at(-1)?.id ?? null;
      addSection(draft, { id: newSectionId(draft, section.title), rev: 0, order: 0, ...section, edited: { by: HUMAN, at: at() } }, last);
    }
  };

  const write = (draft: Plan, id: Id, was: SectionWords, now: SectionWords): DocSection => {
    const section = findIn(draft.sections, id, "section");
    for (const part of ["title", "text", "below"] as const) {
      if (now[part] === undefined) continue;
      if ((section[part] ?? "") !== (was[part] ?? "")) throw new SuperWireError("stale_revision", `"${section.title}" was changed somewhere else while you were writing.`);
      if (part !== "below") section[part] = part === "title" ? requireText(now.title, "A section needs a title.") : now[part];
      else if (now.below) section.below = now.below;
      else delete section.below;
    }
    section.edited = { by: HUMAN, at: at() };
    return section;
  };

  return {
    async approve(id) {
      // Linked files edited while this waited: the submission leaves "waiting" in the same update that applies
      // it, which is how linkedFiles.check() knows to hold the new proof to the stamps taken on arrival.
      // The store moves an approved submission to archive/ in that same write.
      await updateAndPlace((draft) => {
        const submission = findSubmission(draft, id);
        if (submission.status === "approved") return;
        requireWaiting(submission);
        validateChanges(draft, submission.changes, "agent");
        requireSameText(draft, submission);
        requireNewest(draft, submission);
        applyChanges(draft, withoutOldHandoffs(draft, submission), { by: submission.by, at: submission.at });
        submission.status = "approved";
        submission.decided = { at: at() };
        draft.submissions = draft.submissions.filter((other) => !isReplacedBy(draft, other, submission));
      });
    },

    // The rejected submission stays in submissions/, because that is where agents read the reason.
    async reject(id, reason) {
      const why = requireText(reason, "Say why you are rejecting this, so the agent knows what to do differently.");
      await store.update((draft) => {
        const submission = findSubmission(draft, id);
        if (submission.status === "rejected") return;
        requireWaiting(submission);
        submission.status = "rejected";
        submission.decided = { at: at(), reason: why };
      });
    },

    async edit(changes) {
      await updateAndPlace((draft) => applyAsHuman(draft, changes));
    },

    async editGame({ name, pitch }) {
      const title = name === undefined ? undefined : requireText(name, "Give the game a name.");
      await store.update(({ game }) => {
        if (title !== undefined) game.name = title;
        if (pitch !== undefined) game.pitch = pitch.trim();
      });
    },

    async editGameRule(text, next) {
      const words = requireText(next, "Write the rule first.");
      await store.update(({ game }) => {
        const index = gameRuleIndex(game, text);
        if (game.rules.some((rule, i) => i !== index && rule === words)) throw new SuperWireError("exists", "The whole game already has this rule.");
        game.rules[index] = words;
        forgetRemoved(game, words);
      });
    },

    async removeGameRule(text, reason) {
      const why = requireText(reason, "Say why this is being removed.");
      await store.update(({ game }) => {
        game.rules.splice(gameRuleIndex(game, text), 1);
        forgetRemoved(game, text);
        game.removedRules = [...(game.removedRules ?? []), { text, at: at(), reason: why }];
      });
    },

    async reopenGameRule(text) {
      await store.update(({ game }) => {
        if (!game.removedRules?.some((rule) => rule.text === text)) throw new SuperWireError("not_found", "This rule is not off limits any more.");
        forgetRemoved(game, text);
        if (!game.rules.includes(text)) game.rules.push(text);
      });
    },

    async setStatus(item, status, reason) {
      const note = status === "active"
        ? undefined
        : { at: at(), reason: requireText(reason, status === "on_hold" ? "Say why this is on hold." : "Say why this is being removed.") };
      await store.update((draft) => {
        const target = findItem(draft, item);
        const wasRemoved = target.status === "removed";
        target.status = status;
        if (note) target.statusNote = note;
        else delete target.statusNote;
        if (wasRemoved && status !== "removed") for (const made of madeParts(draft, item)) resetBuild(made);
      });
    },

    async confirm(item, kind, note) {
      await store.update((draft) => {
        if (item.kind === "system") throw new SuperWireError("invalid", "Confirm the rules and connections of a system one by one.");
        const target = findTrackable(draft, item);
        const off = offLimits(draft, item);
        if (off) throw new SuperWireError("off_limits", `This is on hold or removed (${off.reason}). Reopen it before confirming it.`);
        target.build = "proven";
        target.proof = { kind, by: HUMAN, at: at(), ...(note?.trim() ? { note: note.trim() } : {}) };
        delete target.stale;
      });
    },

    async mark(ref, mark) {
      await store.update((draft) => {
        if (!ref.rule) throw new SuperWireError("invalid", "Only a rule can be marked valid. Pick one of the system's rules.");
        const rule = findRule(draft, ref.system, ref.rule);
        if (mark === "valid") rule.valid = { at: at() };
        else delete rule.valid;
      });
    },

    async openProblem(input) {
      const title = requireText(input.title, "Give the problem a short title.");
      const id = await store.update((draft) => {
        const newId = slug(title, draft.problems.map((p) => p.id));
        const { kind, detail, about } = input;
        applyAsHuman(draft, [{ type: "add_problem", id: newId, kind, title, detail, about }]);
        return newId;
      });
      // Read it back so the caller gets the saved revision.
      return findIn((await store.load()).problems, id, "problem");
    },

    // The settled problem stays in problems/ so its number is never reused and its key is remembered.
    async settle(id, answer) {
      await updateAndPlace((draft) => {
        const problem = findIn(draft.problems, id, "problem");
        if (problem.status !== "open") throw new SuperWireError("invalid", `Problem ${problem.no} is already settled.`);

        if (answer === null) {
          problem.settled = { at: at(), answer: FINE };
        } else if (typeof answer === "number") {
          const option = problem.options[answer];
          if (!option) throw new SuperWireError("invalid", "That answer does not exist. Pick another or write your own rule.");
          applyAnswer(draft, option.changes, problem.source);
          problem.settled = { at: at(), answer: option.label };
        } else {
          const text = requireText(answer, "Write the rule you want, or pick one of the answers.");
          applyAsHuman(draft, [ownAnswer(draft, problem.about, text)]);
          problem.settled = { at: at(), answer: text };
        }
        problem.status = "settled";
      });
    },

    async archive(kind, id) {
      const plan = await store.load();
      if (kind === "lessons") findIn(plan.lessons, id, "lesson");
      else findIn(plan.walkthroughs, id, "walkthrough");
      await store.archive(kind, id);
    },

    async editWalkthrough(id, { name, steps }) {
      await store.update((draft) => {
        const walk = findIn(draft.walkthroughs, id, "walkthrough");
        // The same checks as for a new one, in a plan that does not have this one yet.
        validateChanges({ ...draft, walkthroughs: draft.walkthroughs.filter((other) => other !== walk) }, [{ type: "add_walkthrough", id, name, steps }], HUMAN);
        walk.name = name;
        walk.steps = structuredClone(steps);
      });
    },

    async dropIdea(system, index) {
      await store.update((draft) => {
        const { ideas } = findIn(draft.systems, system, "system");
        if (!(index in ideas)) throw new SuperWireError("not_found", "That idea is no longer in the plan.");
        ideas.splice(index, 1);
      });
    },

    async markNote(id, mark) {
      await store.update((draft) => {
        const note = findIn(draft.notes, id, "note");
        if (mark) note.mark = mark;
        else delete note.mark;
      });
    },

    async finishNotes() {
      await store.update((draft) => {
        applyAsHuman(draft, notesToChanges(draft));
        // The store moves whatever leaves the plan to archive/, in the same all-or-nothing write.
        draft.notes = [];
      });
    },

    async move(system, x, y) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new SuperWireError("invalid", "That is not a place on the map.");
      await updateAndPlace((draft) => {
        findIn(draft.systems, system, "system");
        draft.layout[system] = { x, y };
      });
    },

    async startDocument(from) {
      await store.update((draft) => {
        requireNoDocument(draft);
        const systems = from === "blank" ? [] : draft.systems.filter((s) => s.status === "active");
        addSections(draft, [
          { title: FIRST_TITLE, text: "" },
          // What the game needs first is read first.
          ...[...systems.filter((s) => s.when === "ship"), ...systems.filter((s) => s.when === "later")]
            .map(({ id, name, summary, why }) => ({ title: name, text: startingWords(summary, why), system: id })),
        ]);
      });
    },

    async importDocument(sections) {
      if (sections.length === 0) throw new SuperWireError("invalid", "There is no writing in that file.");
      await store.update((draft) => {
        requireNoDocument(draft);
        const linked = new Set<Id>();
        addSections(draft, sections.map(({ title, text }) => {
          const system = draft.systems.find((s) => !linked.has(s.id) && isAbout(title, s.name));
          if (system) linked.add(system.id);
          return { title, text, ...(system ? { system: system.id } : {}) };
        }));
      });
    },

    async writeSection(id, was, now) {
      await store.update((draft) => { write(draft, id, was, now); });
    },

    async makeRule(id, was, now, rule, system) {
      const text = requireText(rule, "Select the words that should be the rule first.");
      await updateAndPlace((draft) => {
        if (Object.keys(now).length > 0) write(draft, id, was, now);
        if (system === "game") {
          if (draft.game.rules.some((known) => normalise(known) === normalise(text))) throw new SuperWireError("exists", "The whole game already has this rule.");
          return applyAsHuman(draft, [{ type: "add_game_rule", text }]);
        }
        const { name, rules, status } = findIn(draft.systems, system, "system");
        if (status !== "active") throw new SuperWireError("off_limits", `${name} is on hold or removed. Reopen it before you add a rule.`);
        const same = rules.find((known) => normalise(known.text) === normalise(text));
        if (same) throw new SuperWireError("exists", same.status === "active" ? `${name} already has this rule.` : `${name} had this rule, and you put it on hold or removed it. Reopen it on the page of ${name} instead.`);
        applyAsHuman(draft, [{ type: "add_rule", system, id: slug(text, rules.map((known) => known.id)), text }]);
      });
    },

    async linkSection(id, system) {
      await store.update((draft) => {
        const section = findIn(draft.sections, id, "section");
        delete section.system;
        if (system === null) return;
        const { name } = findIn(draft.systems, system, "system");
        const other = draft.sections.find((s) => s.system === system);
        if (other) throw new SuperWireError("exists", `The rules of ${name} are already in "${other.title}".`);
        section.system = system;
      });
    },

    async moveSection(id, after) {
      await store.update((draft) => {
        const section = findIn(draft.sections, id, "section");
        if (after === id) return;
        if (after !== null) getSection(draft, after);
        addSection(draft, section, after);
      });
    },

    async removeSection(id) {
      findIn((await store.load()).sections, id, "section");
      await store.archive("sections", id);
    },

    acceptOutsideEdit: (path) => store.acceptOutsideEdit(path),
    revertOutsideEdit: (path) => store.revertOutsideEdit(path),
  };
}

function requireText(text: string | undefined, message: string): string {
  const trimmed = text?.trim();
  if (!trimmed) throw new SuperWireError("invalid", message);
  return trimmed;
}

function findIn<T extends { id: Id }>(items: T[], id: Id, what: string): T {
  const found = items.find((item) => item.id === id);
  if (!found) throw new SuperWireError("not_found", `This ${what} is no longer in the plan.`);
  return found;
}

function requireNoDocument(plan: Plan): void {
  if (plan.sections.length > 0) throw new SuperWireError("exists", "This game already has a document. A game has one, so open that instead.");
}

/** What the plan already says about a system, as the first words of its section. */
const startingWords = (...texts: string[]): string =>
  formatWriting(texts.map((text) => ({ kind: "text", spans: [{ text: text.trim().replace(/\s+/g, " ") }] })));

/** "3. The Pets system" is about Pets. */
function isAbout(title: string, name: string): boolean {
  const plain = title.replace(/^[\d.)\s]+/, "").replace(/^the\s+/i, "").replace(/\s+systems?$/i, "");
  return normalise(name) !== "" && [title, plain].some((text) => normalise(text) === normalise(name));
}

const findSubmission = (plan: Plan, id: Id) => findIn(plan.submissions, id, "submission");
const findRule = (plan: Plan, system: Id, rule: Id): Rule => findIn(findIn(plan.systems, system, "system").rules, rule, "rule");

function gameRuleIndex(game: Game, text: string): number {
  const index = game.rules.indexOf(text);
  if (index < 0) throw new SuperWireError("not_found", "This rule is no longer in the plan.");
  return index;
}

function findTrackable(plan: Plan, item: Exclude<ItemRef, { kind: "system" }>): Rule | Wire {
  return item.kind === "wire" ? findIn(plan.wires, item.wire, "connection") : findRule(plan, item.system, item.rule);
}

function findItem(plan: Plan, item: ItemRef): System | Rule | Wire {
  return item.kind === "system" ? findIn(plan.systems, item.system, "system") : findTrackable(plan, item);
}

function requireWaiting(submission: Submission): void {
  if (submission.status !== "waiting") throw new SuperWireError("invalid", `"${submission.title}" was already ${submission.status}.`);
}

/** A removed system takes everything built in it, or connected to it, away with it. */
function madeParts(plan: Plan, item: ItemRef): Trackable[] {
  if (item.kind !== "system") return [findTrackable(plan, item)];
  const wires = plan.wires.filter((wire) => wire.from === item.system || wire.to === item.system);
  return [...findIn(plan.systems, item.system, "system").rules, ...wires];
}

function resetBuild(item: Trackable): void {
  item.build = "not_made";
  item.files = [];
  delete item.proof;
  delete item.stale;
  delete item.reported;
}

/** The person's own wording replaces the first rule the problem is about, or becomes a new rule. */
function ownAnswer(plan: Plan, about: RuleRef[], text: string): Change {
  const ruleIds = (system: Id) => plan.systems.find((s) => s.id === system)?.rules.map((rule) => rule.id) ?? [];
  for (const { system, rule } of about) {
    if (rule && ruleIds(system).includes(rule)) return { type: "edit_rule", system, rule, text };
  }
  const first = about[0];
  if (!first) return { type: "add_game_rule", text };
  return { type: "add_rule", system: first.system, id: slug(text, ruleIds(first.system)), text };
}

/** True for a rejected submission that newer, approved work on one of its systems has overtaken. */
function isReplacedBy(plan: Plan, rejected: Submission, approved: Submission): boolean {
  if (rejected.status !== "rejected" || Date.parse(rejected.at) > Date.parse(approved.at)) return false;
  const [old, now] = [systemsIn(plan, rejected.changes), systemsIn(plan, approved.changes)];
  return old.size === 0 ? now.size === 0 : [...old].some((id) => now.has(id));
}

function requireSameText(plan: Plan, submission: Submission): void {
  const now = readReplaced(plan, submission.changes);
  const changed = [...new Set([...Object.keys(submission.replaces), ...Object.keys(now)])]
    .filter((key) => submission.replaces[key] !== now[key]);
  if (changed.length === 0) return;
  const lines = changed.map((key) => `${nameOf(plan, key)}: was "${submission.replaces[key] ?? ""}", now "${now[key] ?? ""}"`);
  throw new SuperWireError(
    "stale_revision",
    `The plan changed since "${submission.title}" was sent, so nothing was approved. ${lines.join("; ")}. Reject it and ask the agent to send it again.`,
  );
}

/** Refuses a report when a later one about the same thing was approved first, because it would put the older state back. */
function requireNewest(plan: Plan, submission: Submission): void {
  for (const change of submission.changes) {
    if (change.type !== "report_build") continue;
    const { target } = change;
    const wire = "wire" in target ? plan.wires.find((w) => w.id === target.wire) : undefined;
    const rule = "wire" in target ? undefined : plan.systems.find((s) => s.id === target.system)?.rules.find((r) => r.id === target.rule);
    const { reported } = wire ?? rule ?? {};
    if (!reported || !isLater(reported.at, submission.at)) continue;
    throw new SuperWireError(
      "stale_revision",
      `A newer report about "${wire?.label ?? rule?.text}" is already in the plan, so nothing was approved. "${submission.title}" is older and would put the earlier state back. Reject it, and ask the agent to send again anything in it that is still missing.`,
    );
  }
}

/** Only the last handoff counts, so an older one is left behind and the rest of its report can still be approved. */
function withoutOldHandoffs(plan: Plan, submission: Submission): Change[] {
  return submission.changes.filter((change) => {
    const last = change.type === "set_handoff" ? plan.systems.find((s) => s.id === change.system)?.handoff : undefined;
    return !last || !isLater(last.at, submission.at);
  });
}

const isLater = (a: Iso, b: Iso) => Date.parse(a) > Date.parse(b);

/** Turns a key of "replaces" into words: "pets/equip-3.text" becomes "a rule of Pets". */
function nameOf(plan: Plan, key: string): string {
  const [item = "", field = ""] = key.split(".");
  const [id, rule] = item.split("/");
  const system = plan.systems.find((s) => s.id === id);
  if (system) return rule ? `a rule of ${system.name}` : `the ${field} of ${system.name}`;
  const section = plan.sections.find((s) => s.id === id);
  if (section) return `the ${field === "title" ? "title" : "writing"} of "${section.title}"`;
  const wire = plan.wires.find((w) => w.id === id);
  return wire ? `the ${field} of the connection "${wire.label}"` : key;
}
