// The only code that turns a Change into plan data. Pure: no disk, no clock.
import { SuperWireError } from "../shared/types";
import { plainWriting, tidyWriting } from "./writing";
import type { Change, DocSection, ErrorCode, Game, Id, Iso, ItemRef, Plan, Problem, Rule, RuleRef, Status, System, Trackable, Wire } from "../shared/types";

type By = "agent" | "human";
type OfType<T extends Change["type"]> = Extract<Change, { type: T }>;

const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ID_LENGTH = 64;
/** Names Windows keeps for devices. Git for Windows cannot check out "con.json", so a plan using one would not clone. */
export const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/;
/** touched() and basedOn name the game itself by this id, so no system or wire may use it. */
const GAME: Id = "game";

// ---------- Public ----------

/**
 * Checks every change in order, each against the plan as the earlier ones would leave it. Agents are
 * also refused anything that touches or re-creates an item on hold or removed.
 */
export function validateChanges(plan: Plan, changes: Change[], by: By): void {
  if (changes.length === 0) fail("invalid", "There are no changes here. Add at least one.");
  validateOnDraft(copyForChecking(plan), changes, by);
}

/** Edits the draft in place. New items get rev 0, because the store adds 1 to everything it writes. */
export function applyChanges(draft: Plan, changes: Change[], meta: { by: string; at: Iso }): void {
  for (const change of changes) applyOne(draft, change, meta);
}

/**
 * Ids of the items already in the plan that these changes would edit: systems, wires, sections of the document, and
 * "game" for the game's own rules. Items that are only pointed at, such as the two ends of a new wire, are left out.
 */
export function touched(plan: Plan, changes: Change[]): Id[] {
  const ids = new Set<Id>();
  for (const change of changes) {
    const id = editedItem(change);
    if (id !== null && exists(plan, id)) ids.add(id);
  }
  return [...ids];
}

/**
 * The current text behind every edit: "pets.name", "pets/equip-3.text" or "gold-buys-pets.label".
 * An unset optional field reads as "". Items added by the same changes have nothing to replace.
 * A report keeps the text of the rule it is about, because its test only says something about those words.
 */
export function readReplaced(plan: Plan, changes: Change[]): Record<string, string> {
  const replaced: Record<string, string> = {};
  for (const change of changes) {
    if (change.type === "edit_system") {
      const system = plan.systems.find((s) => s.id === change.system);
      if (!system) continue;
      for (const field of ["name", "summary", "why", "when", "icon"] as const) {
        if (change[field] !== undefined) replaced[`${system.id}.${field}`] = system[field] ?? "";
      }
    } else if (change.type === "edit_wire") {
      const wire = plan.wires.find((w) => w.id === change.wire);
      if (!wire) continue;
      for (const field of ["effect", "label", "detail"] as const) {
        if (change[field] !== undefined) replaced[`${wire.id}.${field}`] = wire[field] ?? "";
      }
    } else if (change.type === "edit_section") {
      const section = plan.sections.find((s) => s.id === change.section);
      if (!section) continue;
      for (const field of ["title", "text", "below"] as const) {
        if (change[field] !== undefined) replaced[`${section.id}.${field}`] = section[field] ?? "";
      }
    } else if (change.type === "edit_rule") {
      keepRuleText(change.system, change.rule);
    } else if (change.type === "report_build" && "rule" in change.target) {
      keepRuleText(change.target.system, change.target.rule);
    }
  }
  return replaced;

  function keepRuleText(system: Id, id: Id): void {
    const rule = plan.systems.find((s) => s.id === system)?.rules.find((r) => r.id === id);
    if (rule) replaced[`${system}/${id}.text`] = rule.text;
  }
}

/** Every system these changes have something to do with, through its rules, its wires, a problem or a walkthrough. */
export function systemsIn(plan: Plan, changes: Change[]): Set<Id> {
  const systems = new Set<Id>();
  const addWire = (id: Id) => {
    const wire = plan.wires.find((w) => w.id === id);
    if (wire) systems.add(wire.from).add(wire.to);
  };
  for (const change of changes) {
    switch (change.type) {
      case "add_system": systems.add(change.id); break;
      case "add_wire": systems.add(change.from).add(change.to); break;
      case "edit_wire": addWire(change.wire); break;
      case "add_lesson": if (change.appliesTo !== "game") systems.add(change.appliesTo.system); break;
      case "add_problem": for (const ref of change.about) systems.add(ref.system); break;
      case "report_build": if ("wire" in change.target) addWire(change.target.wire); else systems.add(change.target.system); break;
      case "add_walkthrough": for (const step of change.steps) systems.add(step.system); break;
      case "add_game_rule": break;
      case "add_section": if (change.system !== undefined) systems.add(change.system); break;
      case "edit_section": {
        const system = plan.sections.find((s) => s.id === change.section)?.system;
        if (system !== undefined) systems.add(system);
        break;
      }
      default: systems.add(change.system);
    }
  }
  return systems;
}

/**
 * When and why an item was put off limits. A rule is also off limits with its system, and a wire with
 * the system at either end. null when it is open to agents, or not in the plan at all.
 */
export function offLimits(plan: Plan, item: ItemRef): { at: Iso; reason: string } | null {
  const block = findBlock(plan, item);
  return block && { at: block.at, reason: block.reason };
}

/** Every id a new system, wire or section may not have, because basedOn does not say which of them an id means. */
export const usedIds = (plan: Plan): Id[] => [...plan.systems, ...plan.wires, ...plan.sections].map((item) => item.id);

/** An id for a new section. It never takes the plain name, which a system may want later. */
export const newSectionId = (plan: Plan, title: string): Id => slug(`${title.slice(0, 40)} text`, usedIds(plan));

/** A valid id made from text, with a number added when it is taken. */
export function slug(text: string, taken: Iterable<Id>): Id {
  const used = new Set<Id>(taken).add(GAME);
  const plain = text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
  const base = cutId(plain.replace(/[^a-z0-9]+/g, "-").replace(/^-+/, ""), ID_LENGTH) || "item";
  let id = base;
  for (let n = 2; used.has(id) || DEVICE_NAME.test(id); n++) {
    const ending = `-${n}`;
    id = cutId(base, ID_LENGTH - ending.length) + ending;
  }
  return id;
}

// ---------- Checking ----------

function validateOnDraft(draft: Plan, changes: Change[], by: By): void {
  changes.forEach((change, index) => {
    const place = changes.length > 1 ? `Change ${index + 1} (${change.type}): ` : "";
    withPlace(place, () => {
      checkOne(draft, change, by);
      applyOne(draft, change, { by, at: "" });
      if (change.type === "add_problem") checkOptions(draft, change.options ?? [], by);
    });
  });
}

/** A person picks only one answer, so each is checked alone against the plan it would be applied to. */
function checkOptions(draft: Plan, options: Problem["options"], by: By): void {
  for (const option of options) {
    needText(option.label, "Every answer needs a label.");
    withPlace(`Answer "${option.label}": `, () => {
      // Settling takes no file stamps and needs no claim, so proof must not arrive this way.
      if (option.changes.some((change) => change.type === "report_build")) {
        fail("invalid", "an answer can only change the plan, not report what was made. Send a report instead.");
      }
      validateOnDraft(copyForChecking(draft), option.changes, by);
    });
  }
}

function checkOne(plan: Plan, change: Change, by: By): void {
  switch (change.type) {
    case "add_system":
      checkNewPlanId(plan, change.id, by);
      needText(change.name, "A system needs a name.");
      return checkNotRecreated(plan, change.name, by);

    case "edit_system": {
      const system = openSystem(plan, change.system, by);
      needEdit([change.name, change.summary, change.why, change.when, change.icon]);
      if (change.name === undefined) return;
      needText(change.name, "A system needs a name.");
      return checkNotRecreated(plan, change.name, by, system.name);
    }

    case "add_rule": {
      const system = openSystem(plan, change.system, by);
      checkId(change.id);
      if (system.rules.some((rule) => rule.id === change.id)) {
        checkOpen(plan, { kind: "rule", system: system.id, rule: change.id }, by);
        fail("exists", `${system.name} already has a rule with the id "${change.id}". Edit that rule or use another id.`);
      }
      needText(change.text, "A rule needs text.");
      return checkNotRecreated(plan, change.text, by);
    }

    case "edit_rule": {
      const rule = openRule(plan, change.system, change.rule, by);
      needText(change.text, "A rule needs text.");
      return checkNotRecreated(plan, change.text, by, rule.text);
    }

    case "add_idea":
      openSystem(plan, change.system, by);
      needText(change.text, "An idea needs text.");
      return checkNotRecreated(plan, change.text, by);

    case "add_wire":
      checkNewPlanId(plan, change.id, by);
      openSystem(plan, change.from, by);
      openSystem(plan, change.to, by);
      if (change.from === change.to) fail("invalid", "A wire has to join two different systems.");
      needText(change.label, "A wire needs a short label, such as \"hatch into\".");
      checkNotRecreated(plan, change.label, by);
      if (change.detail !== undefined) checkNotRecreated(plan, change.detail, by);
      return checkWireNotRecreated(plan, change, by);

    case "edit_wire": {
      const wire = openWire(plan, change.wire, by);
      needEdit([change.effect, change.label, change.detail]);
      if (change.label !== undefined) needText(change.label, "A wire needs a short label, such as \"hatch into\".");
      if (change.label !== undefined) checkNotRecreated(plan, change.label, by, wire.label);
      if (change.detail !== undefined) checkNotRecreated(plan, change.detail, by, wire.detail);
      const effect = change.effect ?? wire.effect;
      const label = change.label ?? wire.label;
      if (effect === wire.effect && sameText(label, wire.label)) return;
      return checkWireNotRecreated(plan, { from: wire.from, to: wire.to, effect, label }, by);
    }

    case "add_lesson":
      checkUnused(plan.lessons, change.id, "lesson");
      if (change.appliesTo !== "game") checkRef(plan, change.appliesTo, by);
      needText(change.failed, "A lesson has to say what failed.");
      needText(change.why, "A lesson has to say why it failed.");
      return needText(change.instead, "A lesson has to say what to do instead.");

    case "add_game_rule":
      needText(change.text, "A rule needs text.");
      return checkNotRecreated(plan, change.text, by);

    case "add_problem":
      checkUnused(plan.problems, change.id, "problem");
      needText(change.title, "A problem needs a title.");
      // A person's old note can be about the whole game. An agent has to say where the problem is.
      if (change.about.length === 0 && by === "agent") fail("invalid", "A problem has to name at least one system it is about.");
      return change.about.forEach((ref) => checkRef(plan, ref, by));

    case "add_walkthrough":
      checkUnused(plan.walkthroughs, change.id, "walkthrough");
      if (by === "agent") {
        refuseRecreated(findBlock(plan, { kind: "system", system: change.id }) ?? findBlock(plan, { kind: "wire", wire: change.id }));
      }
      needText(change.name, "A walkthrough needs a name.");
      checkNotRecreated(plan, change.name, by);
      if (change.steps.length === 0) fail("invalid", "A walkthrough needs at least one step.");
      return change.steps.forEach((step) => {
        openSystem(plan, step.system, by);
        needText(step.what, "Every walkthrough step has to say what happens.");
        checkNotRecreated(plan, step.what, by);
      });

    case "report_build":
      if ("wire" in change.target) openWire(plan, change.target.wire, by);
      else openRule(plan, change.target.system, change.target.rule, by);
      change.files.forEach(checkPath);
      if (!change.testPassed) return;
      if (change.build === "not_made") fail("invalid", "Something that is not made cannot have a passed test. Report it as connected.");
      if (Number.isNaN(Date.parse(change.testPassed.at))) fail("invalid", "The time of the passed test is not a valid date.");
      return;

    case "set_handoff":
      openSystem(plan, change.system, by);
      return needText(change.text, "A handoff needs text.");

    case "add_section": {
      checkNewPlanId(plan, change.id, by);
      needText(change.title, "A section needs a title.");
      if (change.system !== undefined) {
        const system = openSystem(plan, change.system, by);
        const other = plan.sections.find((s) => s.system === system.id);
        if (other) fail("exists", `"${other.title}" (${other.id}) is already the section about ${system.name}. Edit that one.`);
      }
      if (change.after !== undefined) getSection(plan, change.after);
      return checkWriting(plan, [change.title, change.text, change.below ?? ""], by);
    }

    case "edit_section": {
      const section = openSection(plan, change.section, by);
      needEdit([change.title, change.text, change.below]);
      if (change.title !== undefined) needText(change.title, "A section needs a title.");
      return checkWriting(plan, [change.title ?? "", change.text ?? "", change.below ?? ""], by, section);
    }

    default:
      return unknownChange(change);
  }
}

/** The document may talk about something off limits, but no line of it may be that thing again. Lines that are already there may stay. */
function checkWriting(plan: Plan, texts: string[], by: By, current?: DocSection): void {
  if (by === "human") return;
  const linesOf = (all: string[]) => all.flatMap((text) => plainWriting(text).split("\n"));
  const known = new Set(current ? linesOf([current.title, current.text, current.below ?? ""]).map(normalise) : []);
  for (const line of linesOf(texts.map(tidyWriting))) if (!known.has(normalise(line))) checkNotRecreated(plan, line, by);
}

function checkId(id: Id): void {
  if (DEVICE_NAME.test(id)) fail("invalid", `"${id}" cannot be an id, because Windows does not allow it as a file name. Use another one.`);
  if (!ID.test(id)) {
    fail("invalid", `"${id}" cannot be an id. Use up to ${ID_LENGTH} lowercase letters, numbers and dashes, starting with a letter or number.`);
  }
}

/** Systems, wires and sections share ids, because basedOn does not say which of them an id means. */
function checkNewPlanId(plan: Plan, id: Id, by: By): void {
  checkId(id);
  if (id === GAME) fail("invalid", `The id "${GAME}" stands for the whole game. Use another id.`);
  if (plan.systems.some((s) => s.id === id)) {
    checkOpen(plan, { kind: "system", system: id }, by);
    fail("exists", `There is already a system with the id "${id}". Edit it or use another id.`);
  }
  if (plan.wires.some((w) => w.id === id)) {
    checkOpen(plan, { kind: "wire", wire: id }, by);
    fail("exists", `There is already a wire with the id "${id}". Edit it or use another id.`);
  }
  if (plan.sections.some((s) => s.id === id)) fail("exists", `The game document already has a section with the id "${id}". Edit it or use another id.`);
}

function checkUnused(items: { id: Id }[], id: Id, kind: string): void {
  checkId(id);
  if (items.some((item) => item.id === id)) fail("exists", `There is already a ${kind} with the id "${id}". Use another id.`);
}

function checkRef(plan: Plan, ref: RuleRef, by: By): void {
  if (ref.rule === undefined) openSystem(plan, ref.system, by);
  else openRule(plan, ref.system, ref.rule, by);
}

/**
 * Refuses anything but the one plain spelling of a path. The same string is used to stamp and watch
 * the file, so two spellings of one file would be watched as two.
 */
function checkPath(path: string): void {
  const plain = path !== "" && !/[\\\0]|^[a-z]:/i.test(path);
  // Windows drops trailing dots and spaces, so ".. " would also climb out of the folder.
  if (!plain || path.split("/").some((part) => /^[. ]*$/.test(part))) {
    fail("invalid", `"${path}" is not a path inside the workspace. Write it from the workspace folder with forward slashes, such as src/pets.lua.`);
  }
}

function needText(text: string, message: string): void {
  if (text.trim() === "") fail("invalid", message);
}

function needEdit(fields: (string | undefined)[]): void {
  if (fields.every((field) => field === undefined)) fail("invalid", "This edit does not change anything. Give at least one new value.");
}

// ---------- Off limits ----------

interface Block { name: string; status: Exclude<Status, "active">; at: Iso; reason: string }

function findBlock(plan: Plan, item: ItemRef): Block | null {
  if (item.kind === "wire") {
    const wire = plan.wires.find((w) => w.id === item.wire);
    if (!wire) return null;
    return ownBlock(wire, wireName(plan, wire))
      ?? findBlock(plan, { kind: "system", system: wire.from })
      ?? findBlock(plan, { kind: "system", system: wire.to });
  }
  const system = plan.systems.find((s) => s.id === item.system);
  if (!system) return null;
  const rule = item.kind === "rule" ? system.rules.find((r) => r.id === item.rule) : undefined;
  return (rule ? ownBlock(rule, rule.text) : null) ?? ownBlock(system, system.name);
}

function ownBlock(item: Pick<System, "status" | "statusNote">, name: string): Block | null {
  if (item.status === "active") return null;
  return { name, status: item.status, at: item.statusNote?.at ?? "", reason: item.statusNote?.reason ?? "no reason was written down" };
}

function checkOpen(plan: Plan, item: ItemRef, by: By): void {
  const block = by === "agent" ? findBlock(plan, item) : null;
  if (block) fail("off_limits", `${describe(block)} Leave it alone. Only a person can reopen it.`);
}

/** Same words under a new id, in another system or as another kind of text is still the same thing. */
function checkNotRecreated(plan: Plan, text: string, by: By, current?: string): void {
  if (by === "human" || (current !== undefined && sameText(text, current))) return;
  for (const system of plan.systems) {
    if (sameText(text, system.name)) refuseRecreated(findBlock(plan, { kind: "system", system: system.id }));
    for (const rule of system.rules) {
      if (sameText(text, rule.text)) refuseRecreated(findBlock(plan, { kind: "rule", system: system.id, rule: rule.id }));
    }
  }
  const gone = plan.game.removedRules?.find((rule) => sameText(text, rule.text));
  if (gone) refuseRecreated({ name: gone.text, status: "removed", at: gone.at, reason: gone.reason });
}

/** Labels are short and shared by many wires, so a wire is the same one only between the same two systems. */
function checkWireNotRecreated(plan: Plan, wire: Pick<Wire, "from" | "to" | "effect" | "label">, by: By): void {
  if (by === "human") return;
  for (const old of plan.wires) {
    if (old.from !== wire.from || old.to !== wire.to) continue;
    if (old.effect === wire.effect || sameText(old.label, wire.label)) refuseRecreated(ownBlock(old, wireName(plan, old)));
  }
}

function refuseRecreated(block: Block | null): void {
  if (block) fail("off_limits", `This would bring back something that is off limits. ${describe(block)} Leave it out. Only a person can reopen it.`);
}

function describe(block: Block): string {
  const day = block.at.slice(0, 10);
  const state = block.status === "removed" ? `was removed${day && ` on ${day}`}` : `has been on hold${day && ` since ${day}`}`;
  return `"${block.name}" ${state}. Reason: ${block.reason.trim().replace(/[.\s]+$/, "")}.`;
}

function wireName(plan: Plan, wire: Wire): string {
  const name = (id: Id) => plan.systems.find((s) => s.id === id)?.name ?? id;
  return `${name(wire.from)} ${wire.label} ${name(wire.to)}`;
}

function sameText(a: string, b: string): boolean {
  const plain = normalise(a);
  return plain !== "" && plain === normalise(b);
}

/**
 * Spaces go too, so "re-roll", "re roll" and "Reroll!" all match. Characters nobody can see go first, such as the one
 * that makes an emoji colourful: some of them count as letters or accents, and would make the same words differ.
 */
export function normalise(text: string): string {
  const visible = text.replace(/[\p{Default_Ignorable_Code_Point}\p{Me}]+/gu, "");
  return visible.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, "");
}

// ---------- Applying ----------

function applyOne(draft: Plan, change: Change, meta: { by: string; at: Iso }): void {
  switch (change.type) {
    case "add_system":
      draft.systems.push({
        id: change.id, rev: 0, name: change.name, ...(change.icon ? { icon: change.icon } : {}), when: change.when,
        status: "active", summary: change.summary, why: change.why, rules: [], ideas: [],
      });
      return;

    case "edit_system": {
      const system = getSystem(draft, change.system);
      system.name = change.name ?? system.name;
      system.summary = change.summary ?? system.summary;
      system.why = change.why ?? system.why;
      system.when = change.when ?? system.when;
      if (change.icon) system.icon = change.icon;
      else if (change.icon === "") delete system.icon;
      return;
    }

    case "add_rule":
      getSystem(draft, change.system).rules.push({ id: change.id, text: change.text, ...notMade() });
      return;

    case "edit_rule": {
      const rule = getRule(draft, change.system, change.rule);
      if (rule.text !== change.text) dropTrust(rule);
      rule.text = change.text;
      return;
    }

    case "add_idea":
      getSystem(draft, change.system).ideas.push(change.text);
      return;

    case "add_wire":
      draft.wires.push({
        id: change.id, rev: 0, from: change.from, to: change.to, effect: change.effect, label: change.label,
        ...(change.detail ? { detail: change.detail } : {}), ...notMade(),
      });
      return;

    case "edit_wire": {
      const wire = getWire(draft, change.wire);
      wire.effect = change.effect ?? wire.effect;
      wire.label = change.label ?? wire.label;
      if (change.detail) wire.detail = change.detail;
      else if (change.detail === "") delete wire.detail;
      return;
    }

    case "add_lesson":
      draft.lessons.push({
        id: change.id, rev: 0, appliesTo: structuredClone(change.appliesTo), failed: change.failed, why: change.why,
        instead: change.instead, by: meta.by, at: meta.at,
      });
      return;

    case "add_game_rule":
      draft.game.rules.push(change.text);
      // Only a person gets this far with the words of a removed rule, and then it is back.
      forgetRemoved(draft.game, change.text);
      return;

    case "add_problem":
      draft.problems.push({
        id: change.id, rev: 0, no: Math.max(0, ...draft.problems.map((p) => p.no)) + 1, kind: change.kind,
        title: change.title, detail: change.detail, about: structuredClone(change.about),
        options: structuredClone(change.options ?? []), source: meta.by, status: "open",
      });
      return;

    case "add_walkthrough":
      draft.walkthroughs.push({ id: change.id, rev: 0, name: change.name, steps: structuredClone(change.steps) });
      return;

    case "report_build":
      return applyReport(draft, change, meta);

    case "set_handoff":
      getSystem(draft, change.system).handoff = { by: meta.by, at: meta.at, text: change.text };
      return;

    case "add_section": {
      const above = change.after === undefined ? draft.sections.at(-1) : getSection(draft, change.after);
      addSection(draft, {
        id: change.id, rev: 0, title: change.title.trim(), order: 0, ...(change.system !== undefined ? { system: change.system } : {}),
        text: tidyWriting(change.text), ...withBelow(tidyWriting(change.below ?? "")), edited: { by: meta.by, at: meta.at },
      }, above?.id ?? null);
      return;
    }

    case "edit_section": {
      const section = getSection(draft, change.section);
      section.title = change.title?.trim() ?? section.title;
      if (change.text !== undefined) section.text = tidyWriting(change.text);
      if (change.below !== undefined) {
        delete section.below;
        Object.assign(section, withBelow(tidyWriting(change.below)));
      }
      section.edited = { by: meta.by, at: meta.at };
      return;
    }

    default:
      return unknownChange(change);
  }
}

const withBelow = (below: string): Pick<DocSection, "below"> => (below ? { below } : {});

/** Puts a section in the document, under another one or at the top. Only the ones that must make room get a new place. */
export function addSection(draft: Plan, section: DocSection, after: Id | null): void {
  const rest = draft.sections.filter((s) => s !== section);
  const at = after === null ? 0 : rest.findIndex((s) => s.id === after) + 1;
  const above = rest[at - 1]?.order, below = rest[at]?.order;
  section.order = above === undefined ? (below ?? 2) - 1 : below === undefined ? above + 1 : (above + below) / 2;
  draft.sections = [...rest.slice(0, at), section, ...rest.slice(at)];
  // Two people can give their sections the same place, and halves run out after about fifty in one gap.
  if (section.order === above || section.order === below) draft.sections.forEach((s, i) => { s.order = i + 1; });
}

/** files is the full list, so it replaces the old one. */
function applyReport(draft: Plan, change: OfType<"report_build">, meta: { by: string; at: Iso }): void {
  const item: Trackable = "wire" in change.target
    ? getWire(draft, change.target.wire)
    : getRule(draft, change.target.system, change.target.rule);
  item.files = [...new Set(change.files)];
  item.reported = { by: meta.by, at: meta.at };
  // Older proof was for older work.
  delete item.proof;
  if (change.testPassed) {
    const { at, note } = change.testPassed;
    item.build = "proven";
    item.proof = { kind: "test", by: meta.by, at, ...(note ? { note } : {}) };
  } else {
    item.build = change.build;
  }
  // "Connected, changed since its test" stays true until it is tested again or taken out.
  if (item.build !== "connected") delete item.stale;
}

/** Valid and proof were given to the old words. What was built is still there, so it stays connected. */
export function dropTrust(rule: Rule): void {
  delete rule.valid;
  delete rule.proof;
  if (rule.build === "proven") rule.build = "connected";
}

/** Takes a rule for the whole game off the removed ones. */
export function forgetRemoved(game: Game, text: string): void {
  const left = game.removedRules?.filter((rule) => rule.text !== text && !sameText(rule.text, text)) ?? [];
  if (left.length > 0) game.removedRules = left;
  else delete game.removedRules;
}

function notMade(): Pick<Trackable, "status" | "build" | "files"> {
  return { status: "active", build: "not_made", files: [] };
}

// ---------- Finding ----------

function getSystem(plan: Plan, id: Id): System {
  return plan.systems.find((s) => s.id === id) ?? fail("not_found", `There is no system with the id "${id}".`);
}

function getRule(plan: Plan, systemId: Id, id: Id): Rule {
  const system = getSystem(plan, systemId);
  return system.rules.find((r) => r.id === id) ?? fail("not_found", `${system.name} has no rule with the id "${id}".`);
}

function getWire(plan: Plan, id: Id): Wire {
  return plan.wires.find((w) => w.id === id) ?? fail("not_found", `There is no wire with the id "${id}".`);
}

export function getSection(plan: Plan, id: Id): DocSection {
  return plan.sections.find((s) => s.id === id) ?? fail("not_found", `The game document has no section with the id "${id}".`);
}

/** Finds something for a change. An agent is also told why it may not be there yet and what to do next. */
function find<T>(plan: Plan, by: By, get: () => T, adds: (change: Change) => boolean, lookUp: string): T {
  try {
    return get();
  } catch (error) {
    if (by === "human" || !(error instanceof SuperWireError)) throw error;
    const waiting = plan.submissions.find((s) => s.status === "waiting" && s.changes.some(adds));
    const next = waiting
      ? `It is part of "${waiting.title}", which still waits for a person. Send this again once that is approved.`
      : `${lookUp} If it is new, suggest it with propose_change first.`;
    return fail(error.code, `${error.message} ${next}`);
  }
}

function findSystem(plan: Plan, id: Id, by: By): System {
  return find(plan, by, () => getSystem(plan, id), (c) => c.type === "add_system" && c.id === id, "Use get_overview to see the system ids.");
}

function openSystem(plan: Plan, id: Id, by: By): System {
  const system = findSystem(plan, id, by);
  checkOpen(plan, { kind: "system", system: id }, by);
  return system;
}

function openRule(plan: Plan, system: Id, id: Id, by: By): Rule {
  findSystem(plan, system, by);
  const rule = find(plan, by, () => getRule(plan, system, id), (c) => c.type === "add_rule" && c.system === system && c.id === id,
    `Use open_system with "${system}" to see the ids of its rules.`);
  checkOpen(plan, { kind: "rule", system, rule: id }, by);
  return rule;
}

function openWire(plan: Plan, id: Id, by: By): Wire {
  const wire = find(plan, by, () => getWire(plan, id), (c) => c.type === "add_wire" && c.id === id,
    "Use open_system on one of the two systems it joins to see the ids of its connections.");
  checkOpen(plan, { kind: "wire", wire: id }, by);
  return wire;
}

function openSection(plan: Plan, id: Id, by: By): DocSection {
  const section = find(plan, by, () => getSection(plan, id), (c) => c.type === "add_section" && c.id === id, "Use read_document to see the ids of its sections.");
  if (section.system !== undefined) checkOpen(plan, { kind: "system", system: section.system }, by);
  return section;
}

/** The item whose file the change edits, or null when it only adds a new one. */
function editedItem(change: Change): Id | null {
  switch (change.type) {
    case "edit_system":
    case "add_rule":
    case "edit_rule":
    case "add_idea":
    case "set_handoff":
      return change.system;
    case "edit_wire":
      return change.wire;
    case "report_build":
      return "wire" in change.target ? change.target.wire : change.target.system;
    case "edit_section":
      return change.section;
    case "add_game_rule":
      return GAME;
    default:
      return null;
  }
}

function exists(plan: Plan, id: Id): boolean {
  return id === GAME || usedIds(plan).includes(id);
}

// ---------- Small helpers ----------

/** Changes never edit submissions, notes or layout, so checking does not copy them. */
function copyForChecking(plan: Plan): Plan {
  return { ...structuredClone({ ...plan, submissions: [], notes: [], layout: {} }), submissions: plan.submissions };
}

function cutId(id: string, length: number): string {
  return id.slice(0, length).replace(/-+$/, "");
}

function withPlace(place: string, run: () => void): void {
  try {
    run();
  } catch (error) {
    if (error instanceof SuperWireError) throw new SuperWireError(error.code, place + error.message);
    throw error;
  }
}

function fail(code: ErrorCode, message: string): never {
  throw new SuperWireError(code, message);
}

function unknownChange(change: never): never {
  return fail("invalid", `SuperWire does not know this kind of change: ${JSON.stringify(change)}`);
}
