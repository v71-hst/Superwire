// Stands in for the extension inside the harness page. It keeps the plan in memory and applies each action
// in the simplest way that lets a flow be clicked through. The real rules live in src/core, not here.

import { fixtures } from "../fixtures/tidebreak";
import type { HumanAction, PanelState, Route, ToExtension, ToPanel } from "../../src/shared/protocol";
import type { Change, ItemRef, Plan, Rule, Trackable } from "../../src/shared/types";

export interface HarnessOptions {
  fixture: string;
  route?: Route;
  /** Action names that are refused, or "all". */
  fail: string[];
}
declare global {
  interface Window {
    harness: HarnessOptions;
    /** What the panel asked for so far, so a test can check it. */
    sentActions: HumanAction[];
    /** Replaces the state, as if the plan changed elsewhere. */
    changeState(edit: (state: PanelState) => void): void;
  }
}

const DELAY = 40;
const { fixture, route, fail } = window.harness;
const make = fixtures[fixture];
// "loading" is a state that never arrives.
const loading = fixture === "loading";
if (!make && !loading) throw new Error(`There is no fixture called "${fixture}". Choose from: ${Object.keys(fixtures).join(", ")}`);
const state = (make ?? fixtures["empty"]!)();
let saved: { route?: Route } | undefined = route && { route };
window.sentActions = [];

const send = (message: ToPanel): void => window.postMessage(message, "*");
// A copy, because the real extension sends copies too.
const sendState = (): void => send({ type: "state", state: structuredClone(state) });
window.changeState = (edit) => { edit(state); sendState(); };

Object.assign(window, {
  acquireVsCodeApi: () => ({
    getState: () => saved,
    setState: (next: { route: Route }) => { saved = next; },
    postMessage(message: ToExtension) {
      if (message.type === "ready") return void (loading || setTimeout(sendState, DELAY));
      window.sentActions.push(message.action);
      setTimeout(() => {
        try {
          if (fail.includes("all") || fail.includes(message.action.do)) throw new Error("The plan changed since you opened this, so nothing was saved. Look at it again, then try once more.");
          apply(message.action);
          sendState();
          send({ type: "result", id: message.id, ok: true });
        } catch (error) {
          send({ type: "result", id: message.id, ok: false, message: (error as Error).message });
        }
      }, DELAY);
    },
  }),
});

function need<T>(item: T | undefined): T {
  if (item === undefined) throw new Error("That is no longer in the plan.");
  return item;
}
const now = (): string => new Date().toISOString();
const findRule = (plan: Plan, system: string, rule: string): Rule => need(need(plan.systems.find((s) => s.id === system)).rules.find((r) => r.id === rule));
const find = (plan: Plan, item: ItemRef) =>
  item.kind === "system" ? need(plan.systems.find((s) => s.id === item.system))
    : item.kind === "wire" ? need(plan.wires.find((w) => w.id === item.wire)) : findRule(plan, item.system, item.rule);
const fresh = (): Trackable => ({ status: "active", build: "not_made", files: [] });

function apply(action: HumanAction): void {
  if (action.do === "createPlan") {
    state.plan = need(fixtures["empty"])().plan;
    Object.assign(need(state.plan ?? undefined).game, { name: action.name, pitch: action.pitch ?? "" });
    if (action.findNotes) state.plan!.notes = need(fixtures["tidebreak"])().plan!.notes;
    return;
  }
  if (action.do === "connectAgent") {
    const name = action.agent === "claude" ? "Claude" : "Codex";
    state.agents = [...state.agents.filter((a) => a.name !== name), { name, connected: true }];
    return;
  }
  if (action.do === "retryConnection") { delete state.connectionError; return; }
  if (action.do === "openPlanFile") return;
  const plan = need(state.plan ?? undefined);
  switch (action.do) {
    case "approve":
    case "reject": {
      const submission = need(plan.submissions.find((s) => s.id === action.submission));
      if (action.do === "approve") for (const change of submission.changes) applyChange(plan, change, submission.by);
      // An approved one is archived. A rejected one stays, so agents can read why.
      if (action.do === "approve") plan.submissions = plan.submissions.filter((s) => s !== submission);
      else Object.assign(submission, { status: "rejected", decided: { at: now(), reason: action.reason } });
      return;
    }
    case "editGame": Object.assign(plan.game, { name: action.name ?? plan.game.name, pitch: action.pitch ?? plan.game.pitch }); return;
    case "editGameRule": plan.game.rules = plan.game.rules.map((rule) => (rule === action.text ? action.next : rule)); return;
    case "removeGameRule":
      plan.game.rules = plan.game.rules.filter((rule) => rule !== action.text);
      plan.game.removedRules = [...(plan.game.removedRules ?? []), { text: action.text, at: now(), reason: action.reason }];
      return;
    case "reopenGameRule":
      plan.game.removedRules = (plan.game.removedRules ?? []).filter((rule) => rule.text !== action.text);
      plan.game.rules.push(action.text);
      return;
    case "edit": for (const change of action.changes) applyChange(plan, change, "human"); return;
    case "setStatus": {
      const item = find(plan, action.item);
      item.status = action.status;
      if (action.status === "active") delete item.statusNote;
      else item.statusNote = { at: now(), reason: need(action.reason || undefined) };
      return;
    }
    case "confirm": {
      const item = find(plan, action.item) as Trackable;
      item.build = "proven";
      item.proof = { kind: action.kind, by: "human", at: now() };
      delete item.stale;
      return;
    }
    case "mark": {
      const rule = findRule(plan, action.ref.system, need(action.ref.rule));
      if (action.mark) rule.valid = { at: now() };
      else delete rule.valid;
      return;
    }
    case "openProblem": {
      const no = Math.max(0, ...plan.problems.map((p) => p.no)) + 1;
      plan.problems.push({ ...action.input, id: `problem-${no}`, rev: 1, no, options: [], source: "human", status: "open" });
      return;
    }
    case "settle": {
      const problem = need(plan.problems.find((p) => p.id === action.problem));
      const option = typeof action.answer === "number" ? need(problem.options[action.answer]) : undefined;
      const about = problem.about[0];
      if (option) for (const change of option.changes) applyChange(plan, change, "human");
      else if (action.answer !== null && about?.rule) findRule(plan, about.system, about.rule).text = String(action.answer);
      problem.status = "settled";
      problem.settled = { at: now(), answer: option?.label ?? String(action.answer ?? "Fine as it is") };
      return;
    }
    case "archive":
      if (action.kind === "lessons") plan.lessons = plan.lessons.filter((l) => l.id !== action.id);
      else plan.walkthroughs = plan.walkthroughs.filter((w) => w.id !== action.id);
      return;
    case "dropIdea": need(plan.systems.find((s) => s.id === action.system)).ideas.splice(action.index, 1); return;
    case "editWalkthrough": Object.assign(need(plan.walkthroughs.find((w) => w.id === action.walkthrough)), { name: action.name, steps: action.steps }); return;
    case "markNote": {
      const note = need(plan.notes.find((n) => n.id === action.note));
      if (action.mark) note.mark = action.mark;
      else delete note.mark;
      return;
    }
    case "finishNotes": plan.notes = []; return;
    case "move": plan.layout[action.system] = { x: action.x, y: action.y }; return;
    case "acceptOutsideEdit":
    case "revertOutsideEdit": state.outsideEdits = state.outsideEdits.filter((e) => e.path !== action.path); return;
  }
}

function applyChange(plan: Plan, change: Change, by: string): void {
  const system = (id: string) => need(plan.systems.find((s) => s.id === id));
  switch (change.type) {
    case "add_system": {
      const { type: _, ...rest } = change;
      plan.systems.push({ ...rest, rev: 1, status: "active", rules: [], ideas: [] });
      return;
    }
    case "edit_system": { const { type: _, system: id, ...rest } = change; Object.assign(system(id), rest); return; }
    case "add_rule": system(change.system).rules.push({ id: change.id, text: change.text, ...fresh() }); return;
    case "edit_rule": { const rule = findRule(plan, change.system, change.rule); rule.text = change.text; delete rule.valid; return; }
    case "add_idea": system(change.system).ideas.push(change.text); return;
    case "add_wire": { const { type: _, ...rest } = change; plan.wires.push({ ...rest, rev: 1, ...fresh() }); return; }
    case "edit_wire": { const { type: _, wire, ...rest } = change; Object.assign(need(plan.wires.find((w) => w.id === wire)), rest); return; }
    case "add_lesson": { const { type: _, ...rest } = change; plan.lessons.push({ ...rest, rev: 1, by, at: now() }); return; }
    case "add_game_rule": plan.game.rules.push(change.text); return;
    case "add_problem": {
      const { type: _, options = [], ...rest } = change;
      plan.problems.push({ ...rest, options, rev: 1, no: Math.max(0, ...plan.problems.map((p) => p.no)) + 1, source: by, status: "open" });
      return;
    }
    case "add_walkthrough": { const { type: _, ...rest } = change; plan.walkthroughs.push({ ...rest, rev: 1 }); return; }
    case "set_handoff": system(change.system).handoff = { by, at: now(), text: change.text }; return;
    case "report_build": {
      const item = "wire" in change.target ? need(plan.wires.find((w) => w.id === (change.target as { wire: string }).wire)) : findRule(plan, change.target.system, change.target.rule);
      item.build = change.testPassed ? "proven" : change.build;
      item.files = change.files;
      item.reported = { by, at: now() };
      if (change.testPassed) item.proof = { kind: "test", by, at: change.testPassed.at };
      delete item.stale;
    }
  }
}
