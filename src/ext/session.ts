// One open game folder: its plan, its design checks, its watched files and its connection for agents.

import { unwatchFile, watchFile } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { createAgentApi } from "../core/agentApi";
import { syncProblems } from "../core/checks";
import { createClaims } from "../core/claims";
import { createHumanApi } from "../core/humanApi";
import { importDocument, type ImportedDocument } from "../core/importDocument";
import { createLinkedFiles } from "../core/linkedFiles";
import { findNotes } from "../core/notes";
import { createStore } from "../core/store";
import { startMcpServer } from "../mcp/server";
import type { AgentStatus, HumanAction, PanelState } from "../shared/protocol";
import { SuperWireError, type Claim, type Iso, type StatFile } from "../shared/types";
import { connectAgent } from "./connectAgent";
import { loadConnection } from "./connection";
import type { AgentKind } from "./rulesFile";

export interface Session {
  readonly root: string;
  /** What the panel shows, after everything that was still running has finished. */
  state(): Promise<PanelState>;
  /** Does what a person clicked, and resolves once onState has the result, with a note if there is something to tell. Only panel.ts may call this. */
  act(action: HumanAction): Promise<string | undefined>;
  /** Asks the person first. Also behind a VS Code command, which is why it does not go through act. */
  connectAgent(agent: AgentKind): Promise<void>;
  onState(listener: (state: PanelState) => void): () => void;
  onDispose(listener: () => void): void;
  dispose(): Promise<void>;
}

/** What a session needs VS Code for. Tests hand in their own. */
export interface Host {
  connectAgent: typeof connectAgent;
  openFile(file: string): Promise<void>;
  /** Asks for the file to make the game document from. Undefined when the person changes their mind. */
  pickDocument(folder: string): Promise<string | undefined>;
}

const vscodeHost: Host = {
  connectAgent,
  async openFile(file) {
    const vscode = await import("vscode");
    await vscode.window.showTextDocument(vscode.Uri.file(file));
  },
  async pickDocument(folder) {
    const vscode = await import("vscode");
    const picked = await vscode.window.showOpenDialog({
      title: "Open your game document", openLabel: "Copy into SuperWire", defaultUri: vscode.Uri.file(folder),
      canSelectMany: false, filters: { "Markdown or text": DOCUMENT_TYPES },
    });
    return picked?.[0]?.fsPath;
  },
};

const DOCUMENT_TYPES = ["md", "markdown", "txt"];
/** Pictures inside a Markdown file count here too, so this leaves room for them. */
const DOCUMENT_BYTES = 50_000_000;
/** About ten times a very long design document. The whole plan is sent to the panel whenever it changes. */
const DOCUMENT_LETTERS = 1_500_000;

/** How often linked files are looked at. Only their modified time and size are read. */
const LOOK_MS = 2_000;
/** Claims run out by themselves, so the panel is brought up to date even when nothing is written. */
const TICK_MS = 30_000;
/** The first failure may only mean that another window is still starting up. */
const FIRST_RETRY_MS = 1_000;
const RETRY_MS = 5_000;

/** The plan folders the design checks read or number their problems in. */
const CHECKED = /^(systems|wires|walkthroughs|problems)\//;

/** Says which window agents reach, so a second window on the same game does not call the taken port a problem. */
const SERVING = "serving.json";
interface Serving { pid: number; root: string; agents: Connected[] }
type Connected = { name: string; session: string };

export async function createSession(root: string, host: Host = vscodeHost): Promise<Session> {
  const base = resolve(root);
  const store = createStore(base);
  const claims = createClaims(store);
  const linked = createLinkedFiles(store, statInside(base));
  const agentApi = createAgentApi({ store, claims, linked });
  const human = createHumanApi({ store });

  const stateListeners = new Set<(state: PanelState) => void>();
  const disposeListeners = new Set<() => void>();
  let disposed = false;

  // ---------- The connection for agents ----------

  let server: Awaited<ReturnType<typeof startMcpServer>> | null = null;
  let agents: Connected[] = [];
  let connectionError: string | undefined;
  /** Another window has this game open and answers the agents. This one only shows the plan and saves clicks. */
  let otherWindow = false;
  let failures = 0;
  let mayConnect = true;
  let retryTimer: NodeJS.Timeout | undefined;

  async function openConnection(): Promise<void> {
    mayConnect = false;
    try {
      const { port, token } = await loadConnection(store);
      const started = await startMcpServer({
        api: agentApi, port, token,
        onAgents(list) {
          agents = list;
          void refresh();
        },
      });
      if (disposed) return await started.dispose();
      server = started;
      failures = 0;
      connectionError = undefined;
      otherWindow = false;
    } catch (error) {
      failures++;
      otherWindow = isPortTaken(error) && (await readServing()) !== null;
      connectionError = otherWindow || failures === 1 ? undefined : messageOf(error);
      connectAgainIn(failures === 1 ? FIRST_RETRY_MS : RETRY_MS);
    }
  }

  function connectAgainIn(ms: number): void {
    clearTimeout(retryTimer);
    if (disposed) return;
    retryTimer = setTimeout(() => {
      mayConnect = true;
      void refresh();
    }, ms);
    retryTimer.unref();
  }

  async function closeConnection(): Promise<void> {
    clearTimeout(retryTimer);
    const closing = server;
    server = null;
    agents = [];
    connectionError = undefined;
    otherWindow = false;
    failures = 0;
    mayConnect = true;
    await closing?.dispose();
  }

  /** Who serves this game right now, or null when nobody does. The folder is compared because a copied game brings this file along. */
  async function readServing(): Promise<Serving | null> {
    const saved = await store.readLocal<Partial<Serving> | null>(SERVING, null);
    if (typeof saved?.pid !== "number" || typeof saved.root !== "string" || !Array.isArray(saved.agents)) return null;
    return relative(saved.root, base) === "" && isRunning(saved.pid) ? { pid: saved.pid, root: saved.root, agents: saved.agents } : null;
  }

  // ---------- Watching ----------

  const watched = new Map<string, () => void>();

  /** Asks the file system for the modified time and size every few seconds. Never opens a file or holds on to its folder. */
  function watchOnly(files: string[]): void {
    const wanted = new Set(files);
    for (const [file, listener] of watched) {
      if (wanted.has(file)) continue;
      unwatchFile(file, listener);
      watched.delete(file);
    }
    for (const file of wanted) {
      if (watched.has(file)) continue;
      const listener = () => void refresh();
      watchFile(file, { interval: LOOK_MS, persistent: false }, listener);
      watched.set(file, listener);
    }
  }

  /** The store cannot see a plan that another program, such as Git, puts in a folder that had none. */
  const planFile = join(base, ".superwire", "game.json");

  // ---------- Keeping everything in step ----------

  let running: Promise<void> | null = null;
  let queued: Promise<void> | null = null;
  /** Set by a person's action, whose result has to be checked before it is shown. */
  let checkHere = false;

  /**
   * Resolves after a full pass that started after this call. The checks write only when they find something new, so
   * the pass their own writes ask for changes nothing and ends it.
   */
  function refresh(): Promise<void> {
    if (disposed) return Promise.resolve();
    if (!running) {
      running = pass().finally(() => { running = null; });
      return running;
    }
    queued ??= running.then(() => {
      queued = null;
      return refresh();
    });
    return queued;
  }

  async function pass(): Promise<void> {
    try {
      if (await store.exists()) await keepUp();
      else {
        await closeConnection();
        watchOnly([planFile]);
      }
    } catch (error) {
      report(error);
    }
    if (!disposed) await publish();
  }

  async function keepUp(): Promise<void> {
    if (!server && mayConnect) await openConnection();
    if (server) await attempt(() => store.writeLocal(SERVING, { pid: process.pid, root: base, agents } satisfies Serving));
    // One window at a time does the background work, so two of them never answer each other's writes.
    const mine = !otherWindow;
    if (mine || checkHere) {
      checkHere = false;
      await attempt(() => linked.check());
      await attempt(async () => {
        if (!(await halfAccepted())) await syncProblems(store);
      });
    }
    const files = mine ? (await linked.watched()).filter((file) => isInside(base, file)) : [];
    if (!disposed) watchOnly([planFile, ...files.map((file) => join(base, file))]);
  }

  /**
   * Edits from one Git pull are accepted file by file, so until the last one the plan can hold systems without their
   * wires. Checking that would save problems nobody has, under numbers the pull or a teammate also uses.
   */
  async function halfAccepted(): Promise<boolean> {
    return (await store.outsideEdits()).some(({ path }) => path === "game.json" || CHECKED.test(path));
  }

  let last: { state: PanelState; text: string } | null = null;
  let unreadable: unknown = null;

  async function publish(): Promise<void> {
    try {
      const state = await build();
      const text = JSON.stringify(state);
      unreadable = null;
      if (text === last?.text) return;
      last = { state, text };
      for (const listener of [...stateListeners]) listener(state);
    } catch (error) {
      unreadable = error;
      report(error);
    }
  }

  async function build(): Promise<PanelState> {
    const folder = basename(base);
    if (!(await store.exists())) return { plan: null, folder, claims: [], agents: [], outsideEdits: [] };
    const plan = await store.load();
    const live = await claims.list();
    const here = otherWindow ? (await readServing())?.agents ?? [] : agents;
    return {
      plan, folder, claims: live, agents: agentStatus(here, live), outsideEdits: await store.outsideEdits(),
      ...(connectionError ? { connectionError } : {}),
    };
  }

  // ---------- What a person can do ----------

  async function connect(agent: AgentKind): Promise<void> {
    // At start the first pass may be making the port and token. Making them twice at once would hand out the wrong ones.
    await refresh();
    await host.connectAgent(agent, base, await loadConnection(store));
  }

  async function createPlan(name: string, pitch: string | undefined, withNotes: boolean): Promise<void> {
    await store.create(name, pitch);
    if (!withNotes) return;
    const notes = await findNotes(base);
    await store.update((draft) => {
      const known = new Set(draft.notes.map((note) => note.id));
      draft.notes.push(...notes.filter((note) => !known.has(note.id)));
    });
  }

  async function openPlanFile(path: string): Promise<void> {
    if (!(await store.outsideEdits()).some((edit) => edit.path === path)) {
      throw new SuperWireError("not_found", "That file matches the plan again, so there is nothing left to look at.");
    }
    const file = join(base, ".superwire", path);
    if (!(await stat(file).then((found) => found.isFile(), () => false))) {
      throw new SuperWireError("not_found", "That file was deleted. Undo brings it back.");
    }
    await host.openFile(file);
  }

  /** The one file besides plan files and notes that is ever read, because the person picked it for this. It is never written to. */
  async function openDocument(): Promise<string | undefined> {
    if ((await store.load()).sections.length > 0) throw new SuperWireError("exists", "This game already has a document. A game has one, so open that instead.");
    const file = await host.pickDocument(base);
    if (file === undefined) return undefined;
    const name = basename(file), type = extname(file).slice(1).toLowerCase();
    if (!DOCUMENT_TYPES.includes(type)) throw new SuperWireError("invalid", `${name} is not a Markdown or text file. Save your document as one of those first. In Google Docs that is File, Download, Markdown.`);
    if ((await stat(file)).size > DOCUMENT_BYTES) throw new SuperWireError("invalid", `${name} is too big to open. Take the pictures out, then try again.`);
    const read = importDocument(decode(await readFile(file), name), type !== "txt");
    if (read.sections.length === 0) throw new SuperWireError("invalid", `There is no writing in ${name}.`);
    if (read.sections.reduce((sum, { text }) => sum + text.length, 0) > DOCUMENT_LETTERS) throw new SuperWireError("invalid", `${name} has too much writing for one document. Split it, and open the part about how the game works.`);
    await human.importDocument(read.sections);
    return importNote(name, read);
  }

  async function retryConnection(): Promise<void> {
    mayConnect = true;
    // A person asked, so there is no second chance to wait for.
    failures = Math.max(failures, 1);
    await refresh();
    if (connectionError) throw new Error(connectionError);
  }

  function perform(action: HumanAction): Promise<unknown> {
    switch (action.do) {
      case "createPlan": return createPlan(action.name, action.pitch, action.findNotes);
      case "editGame": return human.editGame(action);
      case "editGameRule": return human.editGameRule(action.text, action.next);
      case "removeGameRule": return human.removeGameRule(action.text, action.reason);
      case "reopenGameRule": return human.reopenGameRule(action.text);
      case "connectAgent": return connect(action.agent);
      case "approve": return human.approve(action.submission);
      case "reject": return human.reject(action.submission, action.reason);
      case "edit": return human.edit(action.changes);
      case "setStatus": return human.setStatus(action.item, action.status, action.reason);
      case "confirm": return human.confirm(action.item, action.kind, action.note);
      case "mark": return human.mark(action.ref, action.mark);
      case "openProblem": return human.openProblem(action.input);
      case "settle": return human.settle(action.problem, action.answer);
      case "archive": return human.archive(action.kind, action.id);
      case "editWalkthrough": return human.editWalkthrough(action.walkthrough, action);
      case "dropIdea": return human.dropIdea(action.system, action.index);
      case "markNote": return human.markNote(action.note, action.mark);
      case "finishNotes": return human.finishNotes();
      case "move": return human.move(action.system, action.x, action.y);
      case "startDocument": return human.startDocument(action.from);
      case "openDocument": return openDocument();
      case "writeSection": return human.writeSection(action.section, action.was, action.now);
      case "makeRule": return human.makeRule(action.section, action.was, action.now, action.rule, action.system);
      case "linkSection": return human.linkSection(action.section, action.system);
      case "moveSection": return human.moveSection(action.section, action.after);
      case "removeSection": return human.removeSection(action.section);
      case "acceptOutsideEdit": return human.acceptOutsideEdit(action.path);
      case "revertOutsideEdit": return human.revertOutsideEdit(action.path);
      case "retryConnection": return retryConnection();
      case "openPlanFile": return openPlanFile(action.path);
    }
  }

  // ---------- Start and end ----------

  const stopListening = store.onChange(() => void refresh());
  const tick = setInterval(() => void refresh(), TICK_MS);
  tick.unref();
  void refresh();

  let ending: Promise<void> | undefined;
  async function end(): Promise<void> {
    disposed = true;
    clearInterval(tick);
    clearTimeout(retryTimer);
    stopListening();
    stateListeners.clear();
    for (const listener of disposeListeners) listener();
    watchOnly([]);
    await running;
    if (server) {
      await server.dispose();
      await attempt(() => store.writeLocal(SERVING, null));
    }
    store.dispose();
  }

  return {
    root: base,
    async state() {
      await refresh();
      if (unreadable) throw unreadable;
      if (!last) throw new Error("This game's folder was closed.");
      return last.state;
    },
    async act(action) {
      if (disposed) throw new Error("This game's folder was closed. Open the map again.");
      checkHere = true;
      try {
        const note = await perform(action);
        return typeof note === "string" ? note : undefined;
      } finally {
        checkHere = true;
        // Also after a failure: part of it may have worked, and the panel should show what is really there.
        await refresh();
      }
    },
    connectAgent: connect,
    onState(listener) {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    onDispose(listener) {
      disposeListeners.add(listener);
    },
    dispose: () => (ending ??= end()),
  };
}

// ---------- Agents ----------

/** One line for everything an agent works on, or one saying it is free. A claim outlives an agent that left. */
function agentStatus(connected: Connected[], claims: Claim[]): AgentStatus[] {
  const working = (claim: Claim) => ({ workingOn: claim.system, minutesLeft: minutesLeft(claim.until) });
  const here = connected.flatMap(({ name, session }): AgentStatus[] => {
    const own = claims.filter((claim) => claim.session === session);
    return own.length > 0 ? own.map((claim) => ({ name, connected: true, ...working(claim) })) : [{ name, connected: true }];
  });
  const gone = claims.filter((claim) => !connected.some(({ session }) => session === claim.session));
  return [...here, ...gone.map((claim) => ({ name: claim.agent, connected: false, ...working(claim) }))];
}

const minutesLeft = (until: Iso): number => Math.max(0, Math.ceil((Date.parse(until) - Date.now()) / 60_000));

// ---------- Files ----------

/** Paths were checked when they were submitted, but plan files can also be edited by hand. */
function isInside(root: string, file: string): boolean {
  const way = relative(root, resolve(root, file));
  return way !== "" && !way.startsWith("..") && !isAbsolute(way);
}

/** Notepad saves some files as UTF-16, which starts with one of two marks. */
function decode(bytes: Buffer, name: string): string {
  const kind = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
  try {
    return new TextDecoder(kind, { fatal: true }).decode(bytes);
  } catch {
    throw new SuperWireError("invalid", `${name} has letters SuperWire cannot read. Save it as UTF-8 and try again.`);
  }
}

function importNote(name: string, { sections, pictures, tables }: ImportedDocument): string {
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  return [
    `Copied ${count(sections.length, "section")} from ${name}.`,
    pictures > 0 && `${count(pictures, "picture")} ${pictures === 1 ? "was" : "were"} left out, because the document only holds text for now.`,
    tables > 0 && `${count(tables, "table")} became ${tables === 1 ? "a list" : "lists"}.`,
  ].filter(Boolean).join(" ");
}

/** A folder counts as no file, because its own time and size hide edits inside it. Any other failure is thrown: a file that cannot be looked at for a moment has not changed. */
function statInside(root: string): StatFile {
  return async (file) => {
    if (!isInside(root, file)) return null;
    try {
      const found = await stat(join(root, file));
      return found.isFile() ? { mtimeMs: found.mtimeMs, size: found.size } : null;
    } catch (error) {
      if (codeOf(error) === "ENOENT" || codeOf(error) === "ENOTDIR") return null;
      throw error;
    }
  };
}

// ---------- Errors ----------

const codeOf = (error: unknown): unknown => (error instanceof Error && "code" in error ? error.code : undefined);
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const isPortTaken = (error: unknown): boolean => error instanceof Error && codeOf(error.cause) === "EADDRINUSE";

/** One failed check must not stop the others. The next change or tick tries it again. */
async function attempt(job: () => Promise<void>): Promise<void> {
  try {
    await job();
  } catch (error) {
    report(error);
  }
}

/** Refusals are normal, such as while a plan file waits for the person to accept an outside edit. */
function report(error: unknown): void {
  if (!(error instanceof SuperWireError)) console.error("SuperWire:", error);
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return codeOf(error) === "EPERM";
  }
}
