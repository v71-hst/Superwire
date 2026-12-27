import { stat } from "node:fs/promises";
import { join } from "node:path";
import * as vscode from "vscode";
import { openPanel } from "./panel";
import { createSession, type Session } from "./session";
import { createSideBar, readTarget, type SideBar } from "./sideBar";

/** One session per open game folder, by the folder's address. */
const sessions = new Map<string, Promise<Session>>();
let sideBar: SideBar | undefined;

// Nothing is returned: other extensions could use it to act as the person.
export function activate(context: vscode.ExtensionContext): void {
  sideBar = createSideBar();
  context.subscriptions.push(
    sideBar,
    vscode.commands.registerCommand("superwire.open", (from?: unknown) => tell(async () => {
      const target = readTarget(from);
      const known = target && (vscode.workspace.workspaceFolders ?? []).find((folder) => folder.uri.toString() === target.game);
      const folder = known ?? await pickFolder();
      if (folder) openPanel(context, await sessionFor(folder), known ? target?.route : undefined);
    })),
    vscode.commands.registerCommand("superwire.connectAgent", () => tell(connectAnAgent)),
    vscode.workspace.onDidChangeWorkspaceFolders(({ added, removed }) => {
      for (const folder of removed) void close(folder.uri.toString());
      startWithPlan(added);
    }),
  );
  startWithPlan(vscode.workspace.workspaceFolders ?? []);
}

export async function deactivate(): Promise<void> {
  await Promise.all([...sessions.keys()].map(close));
}

/** Agents can connect as soon as the folder is open, before anyone looks at the map. */
function startWithPlan(folders: readonly vscode.WorkspaceFolder[]): void {
  for (const folder of folders.filter(isOnDisk)) {
    void stat(join(folder.uri.fsPath, ".superwire", "game.json")).then(() => tell(() => sessionFor(folder)), () => undefined);
  }
}

function sessionFor(folder: vscode.WorkspaceFolder): Promise<Session> {
  const key = folder.uri.toString();
  let session = sessions.get(key);
  if (!session) {
    session = createSession(folder.uri.fsPath);
    sessions.set(key, session);
    session.then((open) => { if (sessions.get(key) === session) sideBar?.watch(key, folder.name, open); }, () => sessions.delete(key));
  }
  return session;
}

async function close(key: string): Promise<void> {
  const session = sessions.get(key);
  sessions.delete(key);
  sideBar?.forget(key);
  await session?.then((open) => open.dispose(), () => undefined);
}

async function connectAnAgent(): Promise<void> {
  const folder = await pickFolder();
  if (!folder) return;
  const picked = await vscode.window.showQuickPick(
    [{ label: "Claude", agent: "claude" as const }, { label: "Codex", agent: "codex" as const }],
    { placeHolder: "Which agent should read this game's plan?" },
  );
  if (picked) await (await sessionFor(folder)).connectAgent(picked.agent);
}

async function pickFolder(): Promise<vscode.WorkspaceFolder | undefined> {
  const folders = (vscode.workspace.workspaceFolders ?? []).filter(isOnDisk);
  if (folders.length === 0) {
    const open = "Open a folder";
    const answer = await vscode.window.showInformationMessage("SuperWire keeps its plan in your game's folder. Open that folder first.", open);
    if (answer === open) await vscode.commands.executeCommand("workbench.action.files.openFolder");
    return undefined;
  }
  if (folders.length === 1) return folders[0];
  const picked = await vscode.window.showQuickPick(
    folders.map((folder) => ({ label: folder.name, description: folder.uri.fsPath, folder })), { placeHolder: "Which game?" },
  );
  return picked?.folder;
}

const isOnDisk = (folder: vscode.WorkspaceFolder): boolean => folder.uri.scheme === "file";

async function tell(job: () => Promise<unknown>): Promise<void> {
  try {
    await job();
  } catch (error) {
    void vscode.window.showErrorMessage(`SuperWire: ${error instanceof Error ? error.message : String(error)}`);
  }
}
