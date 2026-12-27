// Messages between the extension and its panel, plus the interfaces the panel's parts share.
// Owned by the lead: other agents import from here and do not edit it.

import type { Claim, Change, Id, ItemRef, NoteMark, OutsideEdit, Plan, Problem, RuleRef, SectionWords, Status, Walkthrough } from "./types";

export interface AgentStatus { name: string; connected: boolean; workingOn?: Id; minutesLeft?: number }

export interface PanelState {
  /** null until a plan exists in this folder: show the first-run screen. */
  plan: Plan | null;
  folder: string;
  claims: Claim[];
  agents: AgentStatus[];
  outsideEdits: OutsideEdit[];
  /** Set when agents cannot connect, such as when the port is taken. Says what happened and what to do. */
  connectionError?: string;
}

/** Every one of these is a person clicking. None may be exposed as an MCP tool or a VS Code command. */
export type HumanAction =
  | { do: "createPlan"; name: string; pitch?: string; findNotes: boolean }
  | { do: "editGame"; name?: string; pitch?: string }
  | { do: "editGameRule"; text: string; next: string }
  | { do: "removeGameRule"; text: string; reason: string }
  | { do: "reopenGameRule"; text: string }
  | { do: "connectAgent"; agent: "claude" | "codex" }
  | { do: "approve"; submission: Id }
  | { do: "reject"; submission: Id; reason: string }
  | { do: "edit"; changes: Change[] }
  | { do: "setStatus"; item: ItemRef; status: Status; reason?: string }
  | { do: "confirm"; item: ItemRef; kind: "studio" | "human"; note?: string }
  | { do: "mark"; ref: RuleRef; mark: "valid" | null }
  | { do: "openProblem"; input: Pick<Problem, "kind" | "title" | "detail" | "about"> }
  /** null settles it without changing anything. */
  | { do: "settle"; problem: Id; answer: number | string | null }
  | { do: "archive"; kind: "lessons" | "walkthroughs"; id: Id }
  | { do: "editWalkthrough"; walkthrough: Id; name: string; steps: Walkthrough["steps"] }
  | { do: "dropIdea"; system: Id; index: number }
  /** null takes the mark away again. */
  | { do: "markNote"; note: Id; mark: NoteMark | null }
  | { do: "finishNotes" }
  | { do: "move"; system: Id; x: number; y: number }
  | { do: "startDocument"; from: "plan" | "blank" }
  /** Asks for a Markdown or text file in VS Code. The answer says what was left out, or is empty when nothing was picked. */
  | { do: "openDocument" }
  | { do: "writeSection"; section: Id; was: SectionWords; now: SectionWords }
  | { do: "makeRule"; section: Id; was: SectionWords; now: SectionWords; rule: string; system: Id | "game" }
  | { do: "linkSection"; section: Id; system: Id | null }
  | { do: "moveSection"; section: Id; after: Id | null }
  | { do: "removeSection"; section: Id }
  | { do: "acceptOutsideEdit"; path: string }
  | { do: "revertOutsideEdit"; path: string }
  | { do: "retryConnection" }
  /** Opens a plan file in VS Code. Only for a path listed in outsideEdits. */
  | { do: "openPlanFile"; path: string };

export type ToExtension = { type: "ready" } | { type: "action"; id: number; action: HumanAction };
export type ToPanel =
  | { type: "state"; state: PanelState }
  /** Opens a screen the person picked in VS Code's side bar. */
  | { type: "go"; route: Route }
  /** note is something the person should know about what was done. */
  | { type: "result"; id: number; ok: true; note?: string }
  | { type: "result"; id: number; ok: false; message: string };

// ---------- Inside the panel ----------

/** Where the person is. The left panel and the right side both follow this. */
export type Route =
  | { at: "map" }
  | { at: "problem"; problem: Id }
  | { at: "system"; system: Id }
  | { at: "submission"; submission: Id }
  | { at: "walkthrough"; walkthrough: Id }
  | { at: "removed"; item: ItemRef }
  | { at: "notes" }
  /** The game document, at one of its sections if that is given. */
  | { at: "document"; section?: Id };

export interface PanelContext {
  state(): PanelState;
  route(): Route;
  go(route: Route): void;
  /** Returns to the previous route. */
  back(): void;
  /** Resolves when the extension has applied it, with a note if there is one to show; rejects with a message to show. */
  act(action: HumanAction): Promise<string | undefined>;
  /** Fires on new state or a new route. */
  onChange(listener: () => void): () => void;
}

/** A screen part. mount once; it re-renders itself through ctx.onChange until disposed. */
export interface View { element: HTMLElement; dispose(): void }
export type CreateView = (ctx: PanelContext) => View;

/** The renderer sits behind this so it can be swapped without touching plan logic. */
export interface MapScene {
  /** removed: crossed out whatever the look, because a dimmed or active card no longer says it by itself. */
  nodes: { id: Id; name: string; meta: string; icon: string; x: number; y: number; badge?: { no: number; kind: Problem["kind"] }; look: "normal" | "active" | "dim" | "on_hold" | "removed"; removed?: true }[];
  links: { id: Id; from: Id; to: Id; label: string; tone: "normal" | "contradicts" | "look_into" | "dim"; no?: number }[];
}
export interface MapRenderer {
  setScene(scene: MapScene): void;
  setTheme(theme: MapTheme): void;
  /** Keeps the given screen area clear when centring, such as the space under the left panel. */
  setInset(left: number): void;
  focus(ids: Id[]): void;
  fit(): void;
  onSelect(listener: (hit: { node: Id } | { link: Id } | null) => void): void;
  onMove(listener: (id: Id, x: number, y: number) => void): void;
  onConnect(listener: (from: Id, to: Id) => void): void;
  dispose(): void;
}
export interface MapTheme {
  bg: string; dot: string; card: string; hairline: string; link: string; text: string; textMuted: string;
  contradicts: string; onContradicts: string; lookInto: string; onLookInto: string; reducedMotion: boolean;
}
export type CreateMapRenderer = (canvas: HTMLCanvasElement, wasmUrl: string) => Promise<MapRenderer>;
