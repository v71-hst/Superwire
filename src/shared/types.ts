// The contract every part of SuperWire builds against. See docs/SPEC.md for the rules behind it.
// Owned by the lead: other agents import from here and do not edit it.

export type Id = string;
/** ISO 8601 timestamp. */
export type Iso = string;

// ---------- What is stored in <game>/.superwire ----------

export type Status = "active" | "on_hold" | "removed";
/** "tested" drops to "connected" when a linked file changes. */
export type Build = "not_made" | "connected" | "proven";

export interface Proof {
  /** test: reported by an agent. studio and human: only ever set by a person in the panel. */
  kind: "test" | "studio" | "human";
  by: string;
  at: Iso;
  note?: string;
}

/** Anything that can be made, put on hold or removed: systems' rules and wires. */
export interface Trackable {
  status: Status;
  /** Required when status is on_hold or removed. Always written by a person. */
  statusNote?: { at: Iso; reason: string };
  build: Build;
  proof?: Proof;
  /** Set when proof was lost because a linked file changed. */
  stale?: { at: Iso; file: string };
  /** Workspace-relative paths, forward slashes. Only watched for changes, never opened or read. */
  files: string[];
  /** Who last reported on the build state. */
  reported?: { by: string; at: Iso };
}

export interface Rule extends Trackable {
  id: Id;
  text: string;
  /** Marked valid by a person. Cleared whenever the text changes. */
  valid?: { at: Iso };
}

export interface System {
  id: Id;
  rev: number;
  name: string;
  /** Lucide icon name. */
  icon?: string;
  when: "ship" | "later";
  status: Status;
  statusNote?: { at: Iso; reason: string };
  summary: string;
  why: string;
  rules: Rule[];
  ideas: string[];
  handoff?: { by: string; at: Iso; text: string };
}

export type Effect = "gives" | "costs" | "boosts" | "limits" | "unlocks" | "resets" | "turns_into" | "needs";

/** How one system affects another in the design. */
export interface Wire extends Trackable {
  id: Id;
  rev: number;
  from: Id;
  to: Id;
  effect: Effect;
  /** Short verb shown on the map, such as "hatch into". */
  label: string;
  detail?: string;
}

export interface Lesson {
  id: Id;
  rev: number;
  /** "game" applies everywhere. ruleId narrows it to one rule. */
  appliesTo: "game" | { system: Id; rule?: Id };
  failed: string;
  why: string;
  instead: string;
  by: string;
  at: Iso;
}

export interface RuleRef {
  system: Id;
  rule?: Id;
}

/** An open contradiction or question. Its number is the same on every screen. */
export interface Problem {
  id: Id;
  rev: number;
  no: number;
  kind: "contradicts" | "look_into";
  title: string;
  detail: string;
  about: RuleRef[];
  /** Ready-made answers a person can pick. */
  options: { label: string; result: string; changes: Change[] }[];
  /** "human", "check" (found by SuperWire) or an agent name. */
  source: string;
  /** Stable key so an automatic check never raises the same problem twice. */
  key?: string;
  status: "open" | "settled";
  settled?: { at: Iso; answer: string };
}

export interface Walkthrough {
  id: Id;
  rev: number;
  name: string;
  steps: { system: Id; what: string }[];
}

/**
 * One part of the game document: the person's own words, in the small Markdown of src/core/writing.ts. The rules of
 * its system are never copied in here. Every screen draws them from the plan, so they are written down once.
 */
export interface DocSection {
  id: Id;
  rev: number;
  title: string;
  /** Its place from the top. Sections that share one are sorted by id. */
  order: number;
  /** The system it is about, whose rules are shown in it. At most one section per system. */
  system?: Id;
  /** Above the rules. */
  text: string;
  /** Under the rules. */
  below?: string;
  edited: { by: string; at: Iso };
}

export interface Game {
  rev: number;
  name: string;
  pitch: string;
  /** Rules that apply to every system. They have no ids, so each text is in here once. */
  rules: string[];
  /** Game rules a person removed. Off limits to agents, like any other removed rule. */
  removedRules?: RemovedGameRule[];
}

export interface RemovedGameRule { text: string; at: Iso; reason: string }

export type Layout = Record<Id, { x: number; y: number }>;

/** One edit inside a submission. Agents can only use these. */
export type Change =
  | { type: "add_system"; id: Id; name: string; summary: string; why: string; when: System["when"]; icon?: string }
  | { type: "edit_system"; system: Id; name?: string; summary?: string; why?: string; when?: System["when"]; icon?: string }
  | { type: "add_rule"; system: Id; id: Id; text: string }
  | { type: "edit_rule"; system: Id; rule: Id; text: string }
  | { type: "add_idea"; system: Id; text: string }
  | { type: "add_wire"; id: Id; from: Id; to: Id; effect: Effect; label: string; detail?: string }
  | { type: "edit_wire"; wire: Id; effect?: Effect; label?: string; detail?: string }
  | { type: "add_lesson"; id: Id; appliesTo: Lesson["appliesTo"]; failed: string; why: string; instead: string }
  | { type: "add_game_rule"; text: string }
  | { type: "add_problem"; id: Id; kind: Problem["kind"]; title: string; detail: string; about: RuleRef[]; options?: Problem["options"] }
  | { type: "add_walkthrough"; id: Id; name: string; steps: Walkthrough["steps"] }
  /** after is the section it comes under. Without it, the new one goes at the end. */
  | { type: "add_section"; id: Id; title: string; text: string; system?: Id; below?: string; after?: Id }
  | { type: "edit_section"; section: Id; title?: string; text?: string; below?: string }
  /** What was made. target is a rule or a wire. testPassed is the agent's own report. */
  | { type: "report_build"; target: { system: Id; rule: Id } | { wire: Id }; build: "not_made" | "connected"; files: string[]; testPassed?: { at: Iso; note?: string } }
  | { type: "set_handoff"; system: Id; text: string };

/** Work or an edit waiting for a person. Nothing in the plan changes until it is approved. */
export interface Submission {
  id: Id;
  kind: "report" | "change";
  by: string;
  at: Iso;
  title: string;
  /** Revisions the agent read. A submission built on an old revision is refused. */
  basedOn: Record<Id, number>;
  changes: Change[];
  /**
   * The text each edit replaces, saved when it was submitted. Keys look like "pets/equip-3.text".
   * Shows "was / now", and approval is refused if the current text no longer matches.
   */
  replaces: Record<string, string>;
  /** Things the agent asks a person to look at in the engine, such as "the merge screen". */
  lookAt: string[];
  status: "waiting" | "approved" | "rejected";
  decided?: { at: Iso; reason?: string };
}

export type NoteMark = "valid" | "contradicts" | "look_into" | "done" | "outdated";

/** An old note found in the project, sorted once. */
export interface Note {
  id: Id;
  text: string;
  source: string;
  line?: number;
  /** An agent's suggestion. */
  suggested?: { mark: NoteMark; reason: string; about?: RuleRef; by: string };
  /** A person's decision. */
  mark?: NoteMark;
}

/** Everything in .superwire that people share through Git. */
export interface Plan {
  game: Game;
  systems: System[];
  wires: Wire[];
  lessons: Lesson[];
  problems: Problem[];
  walkthroughs: Walkthrough[];
  /** The game document, from top to bottom. Empty until a person starts one. */
  sections: DocSection[];
  submissions: Submission[];
  notes: Note[];
  layout: Layout;
}

// ---------- Kept on this computer only (.superwire/local, ignored by Git) ----------

export interface Claim {
  system: Id;
  agent: string;
  /** MCP session, so two sessions of the same agent do not share a claim. */
  session: string;
  until: Iso;
}

/** A plan file that was changed without going through SuperWire. */
export interface OutsideEdit {
  /** Path inside .superwire. */
  path: string;
  at: Iso;
  summary: string;
  /** The file cannot be read as a plan file. It can be put back or fixed by hand, but not accepted. */
  broken?: boolean;
}

// ---------- Errors ----------

export type ErrorCode =
  | "not_found" | "stale_revision" | "claimed_by_other" | "not_claimed" | "off_limits"
  | "human_only" | "invalid" | "exists" | "corrupt" | "no_plan";

export class SuperWireError extends Error {
  constructor(readonly code: ErrorCode, message: string) {
    super(message);
    this.name = "SuperWireError";
  }
}

// ---------- Storage (src/core/store.ts) ----------

export type PlanFile = "game" | "systems" | "wires" | "lessons" | "problems" | "walkthroughs" | "sections" | "submissions" | "notes" | "layout";

export interface Store {
  readonly root: string;
  exists(): Promise<boolean>;
  /** Creates .superwire with game.json and local/.gitignore. Refuses inside the SuperWire repo. */
  create(name: string, pitch?: string): Promise<void>;
  load(): Promise<Plan>;
  /** Runs one change at a time. mutate edits the draft; only changed items are written, each with rev + 1, all or none. Items that leave the draft, and approved submissions, move to archive/ in the same write. */
  update<T>(mutate: (draft: Plan) => T): Promise<T>;
  /** Moves an item to archive/. */
  archive(kind: Exclude<PlanFile, "game" | "layout">, id: Id): Promise<void>;
  readLocal<T>(name: string, fallback: T): Promise<T>;
  writeLocal(name: string, value: unknown): Promise<void>;
  /** Compares files with the last copy SuperWire wrote. load() keeps returning that copy until a person accepts. */
  outsideEdits(): Promise<OutsideEdit[]>;
  acceptOutsideEdit(path: string): Promise<void>;
  revertOutsideEdit(path: string): Promise<void>;
  /** Fires after any write or outside edit. */
  onChange(listener: () => void): () => void;
  dispose(): void;
}

/** The real store. Only linked files need the extra step, so everything else asks for a plain Store. */
export interface LocalStore extends Store {
  /** Reads, changes and writes a local file as one step, so another VS Code window cannot write in between. change also gets the plan as it is at that moment. */
  updateLocal<T>(name: string, fallback: T, change: (value: T, plan: Plan) => T): Promise<void>;
}

// ---------- What agents can do (src/core/agentApi.ts). The MCP server only ever receives this. ----------

export interface AgentIdentity { name: string; session: string }

export interface AgentApi {
  plan(): Promise<Plan>;
  claims(): Promise<Claim[]>;
  claim(who: AgentIdentity, system: Id, action: "take" | "renew" | "release"): Promise<Claim | null>;
  /** Refuses stale revisions and anything touching an on-hold or removed item. */
  propose(who: AgentIdentity, input: Pick<Submission, "title" | "basedOn" | "changes">): Promise<Submission>;
  /** Like propose, and the agent must hold the claim on the system. */
  report(who: AgentIdentity, system: Id, input: Pick<Submission, "title" | "basedOn" | "changes" | "lookAt">): Promise<Submission>;
  /** Suggests how to sort old notes. */
  suggestNotes(who: AgentIdentity, items: { id: Id; mark: NoteMark; reason: string; about?: RuleRef }[]): Promise<void>;
}

// ---------- What only a person can do (src/core/humanApi.ts). Only the panel receives this. ----------

export type ItemRef = { kind: "system"; system: Id } | { kind: "rule"; system: Id; rule: Id } | { kind: "wire"; wire: Id };

/** The parts of a section that are written by hand. */
export type SectionWords = Partial<Pick<DocSection, "title" | "text" | "below">>;

export interface HumanApi {
  approve(submission: Id): Promise<void>;
  reject(submission: Id, reason: string): Promise<void>;
  /** Direct edits by a person apply at once. */
  edit(changes: Change[]): Promise<void>;
  /** The game's name and its idea in a sentence or two, which agents read first. */
  editGame(input: Partial<Pick<Game, "name" | "pitch">>): Promise<void>;
  /** Rules for the whole game are found by their text. */
  editGameRule(text: string, next: string): Promise<void>;
  removeGameRule(text: string, reason: string): Promise<void>;
  reopenGameRule(text: string): Promise<void>;
  setStatus(item: ItemRef, status: Status, reason?: string): Promise<void>;
  /** "Checked in Studio" or plain approval as proof. */
  confirm(item: ItemRef, kind: "studio" | "human", note?: string): Promise<void>;
  /** Only sets or clears Valid. Contradicts and Look into go through openProblem. */
  mark(ref: RuleRef, mark: "valid" | null): Promise<void>;
  openProblem(input: Pick<Problem, "kind" | "title" | "detail" | "about">): Promise<Problem>;
  /** answer is an option index, the person's own rule text, or null to change nothing because it is fine as it is. */
  settle(problem: Id, answer: number | string | null): Promise<void>;
  /** Takes a wrong lesson or an old walkthrough out of the plan. The file moves to archive/. */
  archive(kind: "lessons" | "walkthroughs", id: Id): Promise<void>;
  editWalkthrough(id: Id, input: Pick<Walkthrough, "name" | "steps">): Promise<void>;
  dropIdea(system: Id, index: number): Promise<void>;
  /** null takes the mark away again, so the note counts as unsorted. */
  markNote(note: Id, mark: NoteMark | null): Promise<void>;
  /** Turns valid notes into plan changes, opens a problem for each doubtful one, and archives them all in one write. */
  finishNotes(): Promise<void>;
  move(system: Id, x: number, y: number): Promise<void>;
  /** plan: a section for every system in the plan. blank: one empty page. Refused once there is a document. */
  startDocument(from: "plan" | "blank"): Promise<void>;
  /** Starts the document with sections from a file. One named like a system is linked to it. */
  importDocument(sections: Pick<DocSection, "title" | "text">[]): Promise<void>;
  /** Saves what was typed. was holds the words it was typed over, and a mismatch is refused so nobody's writing is lost. */
  writeSection(section: Id, was: SectionWords, now: SectionWords): Promise<void>;
  /** Saves the writing and adds a rule in one step, so a sentence that becomes a rule is never in both places or in neither. */
  makeRule(section: Id, was: SectionWords, now: SectionWords, rule: string, system: Id | "game"): Promise<void>;
  /** null takes the rules out of the section. The plan keeps them. */
  linkSection(section: Id, system: Id | null): Promise<void>;
  /** after is the section it goes under, or null for the top. */
  moveSection(section: Id, after: Id | null): Promise<void>;
  /** The file moves to archive/. */
  removeSection(section: Id): Promise<void>;
  acceptOutsideEdit(path: string): Promise<void>;
  revertOutsideEdit(path: string): Promise<void>;
}

// ---------- Design checks (src/core/checks.ts, src/core/trace.ts) ----------

export type FoundProblem = Pick<Problem, "kind" | "title" | "detail" | "about" | "options"> & { key: string };
export type RunChecks = (plan: Plan) => FoundProblem[];

export interface TraceStep {
  system: Id;
  what: string;
  /** The wire that leads to the next step, if the plan has one. */
  wire?: Id;
  problems: number[];
  notes: string[];
}
export type TraceDesign = (plan: Plan, walk: Pick<Walkthrough, "name" | "steps">) => { steps: TraceStep[]; found: FoundProblem[] };

// ---------- Linked files (src/core/linkedFiles.ts) ----------

/** Uses only the modified time and size from the file system. Never opens a file. */
export interface FileStamp { mtimeMs: number; size: number }
/** null when there is no file there. A folder counts as no file, because its own time and size hide edits inside it. */
export type StatFile = (relativePath: string) => Promise<FileStamp | null>;
