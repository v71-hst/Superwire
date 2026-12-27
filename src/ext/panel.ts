// The panel's tab. Every message from it is checked here, and this is the only place that passes a person's click on.

import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import * as vscode from "vscode";
import { z } from "zod";
import { idSchema, noteMarkSchema, planChangeSchema, ruleRefSchema, statusSchema, stepsSchema } from "../core/schema";
import type { HumanAction, Route, ToExtension, ToPanel } from "../shared/protocol";
import type { Session } from "./session";

// ---------- What the panel may ask for ----------

const itemSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("system"), system: idSchema }),
  z.strictObject({ kind: z.literal("rule"), system: idSchema, rule: idSchema }),
  z.strictObject({ kind: z.literal("wire"), wire: idSchema }),
]);

const wordsSchema = z.strictObject({ title: z.string().optional(), text: z.string().optional(), below: z.string().optional() });

const action = <K extends HumanAction["do"], Shape extends z.ZodRawShape>(name: K, shape: Shape) => z.strictObject({ do: z.literal(name), ...shape });

/** One entry per action, so a new one in protocol.ts does not compile until it is checked here. */
const actions: { [K in HumanAction["do"]]: z.ZodType<Extract<HumanAction, { do: K }>> } = {
  createPlan: action("createPlan", { name: z.string(), pitch: z.string().optional(), findNotes: z.boolean() }),
  editGame: action("editGame", { name: z.string().optional(), pitch: z.string().optional() }),
  editGameRule: action("editGameRule", { text: z.string(), next: z.string() }),
  removeGameRule: action("removeGameRule", { text: z.string(), reason: z.string() }),
  reopenGameRule: action("reopenGameRule", { text: z.string() }),
  connectAgent: action("connectAgent", { agent: z.enum(["claude", "codex"]) }),
  approve: action("approve", { submission: idSchema }),
  reject: action("reject", { submission: idSchema, reason: z.string() }),
  // A person confirms what was made. Only an agent reports it.
  edit: action("edit", { changes: z.array(planChangeSchema) }),
  setStatus: action("setStatus", { item: itemSchema, status: statusSchema, reason: z.string().optional() }),
  confirm: action("confirm", { item: itemSchema, kind: z.enum(["studio", "human"]), note: z.string().optional() }),
  mark: action("mark", { ref: ruleRefSchema, mark: z.literal("valid").nullable() }),
  openProblem: action("openProblem", {
    input: z.strictObject({ kind: z.enum(["contradicts", "look_into"]), title: z.string(), detail: z.string(), about: z.array(ruleRefSchema) }),
  }),
  settle: action("settle", { problem: idSchema, answer: z.union([z.int().nonnegative(), z.string()]).nullable() }),
  archive: action("archive", { kind: z.enum(["lessons", "walkthroughs"]), id: idSchema }),
  editWalkthrough: action("editWalkthrough", { walkthrough: idSchema, name: z.string(), steps: stepsSchema }),
  dropIdea: action("dropIdea", { system: idSchema, index: z.int().nonnegative() }),
  markNote: action("markNote", { note: idSchema, mark: noteMarkSchema.nullable() }),
  finishNotes: action("finishNotes", {}),
  move: action("move", { system: idSchema, x: z.number(), y: z.number() }),
  startDocument: action("startDocument", { from: z.enum(["plan", "blank"]) }),
  openDocument: action("openDocument", {}),
  writeSection: action("writeSection", { section: idSchema, was: wordsSchema, now: wordsSchema }),
  makeRule: action("makeRule", { section: idSchema, was: wordsSchema, now: wordsSchema, rule: z.string(), system: idSchema }),
  linkSection: action("linkSection", { section: idSchema, system: idSchema.nullable() }),
  moveSection: action("moveSection", { section: idSchema, after: idSchema.nullable() }),
  removeSection: action("removeSection", { section: idSchema }),
  acceptOutsideEdit: action("acceptOutsideEdit", { path: z.string() }),
  revertOutsideEdit: action("revertOutsideEdit", { path: z.string() }),
  retryConnection: action("retryConnection", {}),
  openPlanFile: action("openPlanFile", { path: z.string() }),
};

export const messageSchema: z.ZodType<ToExtension> = z.union([
  z.strictObject({ type: z.literal("ready") }),
  z.strictObject({ type: z.literal("action"), id: z.int(), action: z.union(Object.values(actions)) }),
]);
const answerable = z.object({ type: z.literal("action"), id: z.int() });

// ---------- The tab ----------

const tabs = new WeakMap<Session, { tab: vscode.WebviewPanel; go(route: Route): void }>();

/** Shows the game's one tab, or opens it, on a screen of choice. */
export function openPanel(context: vscode.ExtensionContext, session: Session, route?: Route): void {
  const known = tabs.get(session);
  if (known) {
    known.tab.reveal();
    if (route) known.go(route);
    return;
  }

  const dist = vscode.Uri.joinPath(context.extensionUri, "dist");
  const several = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
  const tab = vscode.window.createWebviewPanel(
    "superwire", several ? `SuperWire: ${basename(session.root)}` : "SuperWire", vscode.ViewColumn.Active,
    // Kept while another tab is in front, so half-typed text is not lost.
    { enableScripts: true, localResourceRoots: [dist], retainContextWhenHidden: true },
  );
  const media = (name: string): vscode.Uri => vscode.Uri.joinPath(context.extensionUri, "media", name);
  tab.iconPath = { light: media("open-light.svg"), dark: media("open-dark.svg") };

  let open = true;
  const send = (message: ToPanel): void => {
    if (open) void tab.webview.postMessage(message);
  };
  /** A new page has nothing to show until it has the plan, so its first screen waits for that. */
  let started = false, first = route;
  tabs.set(session, { tab, go(next) { if (started) send({ type: "go", route: next }); else first = next; } });
  const stop = session.onState((state) => send({ type: "state", state }));
  session.onDispose(() => { if (open) tab.dispose(); });
  tab.onDidDispose(() => {
    open = false;
    tabs.delete(session);
    stop();
  });
  tab.webview.onDidReceiveMessage(async (message: unknown) => {
    await receive(session, message, send);
    if (started || !messageSchema.safeParse(message).success) return;
    started = true;
    if (first) send({ type: "go", route: first });
  });
  tab.webview.html = panelHtml(tab.webview, dist);
}

async function receive(session: Session, raw: unknown, send: (message: ToPanel) => void): Promise<void> {
  const read = messageSchema.safeParse(raw);
  if (!read.success) {
    const { data } = answerable.safeParse(raw);
    if (data) send({ type: "result", id: data.id, ok: false, message: "SuperWire did not understand that click, so nothing was changed. Close this tab and open the map again." });
    return;
  }
  const message = read.data;
  if (message.type === "ready") {
    try {
      send({ type: "state", state: await session.state() });
    } catch (error) {
      void vscode.window.showErrorMessage(`SuperWire could not read the plan, and left it as it is. Fix this, then open the map again: ${messageOf(error)}`);
    }
    return;
  }
  try {
    const note = await session.act(message.action);
    send({ type: "result", id: message.id, ok: true, ...(note ? { note } : {}) });
  } catch (error) {
    send({ type: "result", id: message.id, ok: false, message: messageOf(error) });
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Only our own script may run, and it may only fetch from the extension's dist folder, where the map's wasm file is. */
export function panelHtml(webview: Pick<vscode.Webview, "asWebviewUri" | "cspSource">, dist: vscode.Uri): string {
  const file = (name: string): string => webview.asWebviewUri(vscode.Uri.joinPath(dist, name)).toString();
  const nonce = randomBytes(18).toString("base64");
  const policy = `default-src 'none'; script-src 'nonce-${nonce}' 'wasm-unsafe-eval'; connect-src ${webview.cspSource}`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>SuperWire</title>
</head>
<body data-wasm="${file("canvaskit.wasm")}">
<script nonce="${nonce}" src="${file("webview.js")}"></script>
</body>
</html>
`;
}
