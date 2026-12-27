import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as vscode from "vscode";
import manifest from "../package.json";
import { activate, deactivate } from "../src/ext/extension";
import { messageSchema, openPanel } from "../src/ext/panel";
import { createSession, type Session } from "../src/ext/session";
import type { HumanAction, PanelState, ToPanel } from "../src/shared/protocol";

// ---------- A small stand-in for VS Code ----------

interface Tab {
  title: string;
  options: vscode.WebviewPanelOptions & vscode.WebviewOptions;
  html: string;
  sent: ToPanel[];
  shown: number;
  closed: boolean;
  /** A message from the page. */
  receive(message: unknown): Promise<void>;
  dispose(): void;
  onSent?: (message: ToPanel) => void;
}

const code = vi.hoisted(() => ({
  tabs: [] as unknown[],
  folders: [] as { name: string; uri: { scheme: string; fsPath: string; toString(): string } }[],
  commands: new Map<string, (...args: unknown[]) => Promise<void>>(),
  foldersChanged: undefined as ((change: unknown) => void) | undefined,
  /** What the person picks in the next question. */
  pick: (items: { label: string }[]): unknown => items[0],
  info: [] as string[],
  errors: [] as string[],
  ran: [] as string[],
  sideBar: undefined as unknown,
}));
const tabs = code.tabs as Tab[];

vi.mock("vscode", () => {
  const uri = (path: string) => ({ scheme: "file", path: path.replaceAll("\\", "/"), fsPath: path, toString: () => `file:///${path.replaceAll("\\", "/")}` });
  return {
    Uri: { file: uri, joinPath: (base: { fsPath: string }, ...parts: string[]) => uri([base.fsPath, ...parts].join("/")) },
    ViewColumn: { Active: -1 },
    ThemeIcon: class { constructor(readonly id: string) {} },
    ThemeColor: class { constructor(readonly id: string) {} },
    TreeItem: class { constructor(readonly label: string) {} },
    TreeItemCollapsibleState: { Expanded: 2 },
    EventEmitter: class { event = () => ({ dispose: () => undefined }); fire() {} dispose() {} },
    ProgressLocation: { Notification: 15 },
    extensions: { getExtension: () => undefined },
    commands: {
      registerCommand: (name: string, run: () => Promise<void>) => { code.commands.set(name, run); return { dispose: () => code.commands.delete(name) }; },
      executeCommand: async (name: string) => void code.ran.push(name),
    },
    workspace: {
      get workspaceFolders() { return code.folders.length > 0 ? code.folders : undefined; },
      onDidChangeWorkspaceFolders: (listener: (change: unknown) => void) => { code.foldersChanged = listener; return { dispose: () => undefined }; },
    },
    window: {
      showInformationMessage: async (text: string, ...items: string[]) => { code.info.push(text); return items.find((item) => typeof item === "string"); },
      showErrorMessage: async (text: string) => void code.errors.push(text),
      createTreeView: (id: string, options: object) => (code.sideBar = { id, ...options, dispose: () => undefined }),
      showQuickPick: async (items: { label: string }[]) => code.pick(items),
      createWebviewPanel(_type: string, title: string, _column: number, options: Tab["options"]) {
        const gone: (() => void)[] = [];
        let receive: (message: unknown) => Promise<void> = async () => undefined;
        const tab: Tab = {
          title, options, html: "", sent: [], shown: 0, closed: false,
          receive: (message) => receive(message),
          dispose() { if (tab.closed) return; tab.closed = true; for (const listener of gone) listener(); },
        };
        code.tabs.push(tab);
        return {
          reveal: () => { tab.shown++; },
          dispose: tab.dispose,
          onDidDispose: (listener: () => void) => { gone.push(listener); },
          webview: {
            cspSource: "http://superwire.test",
            asWebviewUri: (file: { path: string }) => ({ toString: () => `http://superwire.test/${file.path.split("/").at(-1)}` }),
            set html(value: string) { tab.html = value; },
            onDidReceiveMessage: (listener: typeof receive) => { receive = listener; },
            postMessage: async (message: ToPanel) => { if (tab.closed) throw new Error("Webview is disposed"); tab.sent.push(message); tab.onSent?.(message); },
          },
        };
      },
    },
  };
});

const context = { extensionUri: { fsPath: "C:/ext" }, subscriptions: [] } as unknown as vscode.ExtensionContext;
const folders: string[] = [];
async function newFolder(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "superwire-panel-"));
  folders.push(folder);
  return folder;
}
const asFolder = (path: string, scheme = "file") => ({ name: path.split(/[\\/]/).at(-1)!, uri: { scheme, fsPath: path, toString: () => `${scheme}:${path}` } });

beforeEach(() => {
  code.tabs.length = code.folders.length = code.info.length = code.errors.length = code.ran.length = 0;
  code.commands.clear();
  code.pick = (items) => items[0];
});
afterEach(async () => {
  await deactivate();
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ---------- Messages ----------

describe("messages from the panel", () => {
  const good: HumanAction[] = [
    { do: "createPlan", name: "Game", findNotes: true }, { do: "createPlan", name: "Game", pitch: "Pets", findNotes: true },
    { do: "editGame", pitch: "Pets" }, { do: "editGameRule", text: "a", next: "b" }, { do: "removeGameRule", text: "a", reason: "No" }, { do: "reopenGameRule", text: "a" }, { do: "connectAgent", agent: "codex" }, { do: "approve", submission: "s" }, { do: "reject", submission: "s", reason: "No" },
    { do: "edit", changes: [{ type: "add_game_rule", text: "x" }] }, { do: "setStatus", item: { kind: "wire", wire: "w" }, status: "active" },
    { do: "confirm", item: { kind: "rule", system: "s", rule: "r" }, kind: "studio" }, { do: "mark", ref: { system: "s", rule: "r" }, mark: null },
    { do: "openProblem", input: { kind: "look_into", title: "t", detail: "", about: [{ system: "s" }] } }, { do: "settle", problem: "p", answer: 0 }, { do: "settle", problem: "p", answer: "My rule" }, { do: "settle", problem: "p", answer: null },
    { do: "archive", kind: "lessons", id: "l" }, { do: "dropIdea", system: "s", index: 0 }, { do: "markNote", note: "n", mark: "done" }, { do: "markNote", note: "n", mark: null },
    { do: "editWalkthrough", walkthrough: "w", name: "n", steps: [{ system: "s", what: "x" }] }, { do: "finishNotes" },
    { do: "move", system: "s", x: -4.5, y: 0 }, { do: "acceptOutsideEdit", path: "systems/s.json" }, { do: "revertOutsideEdit", path: "systems/s.json" }, { do: "retryConnection" }, { do: "openPlanFile", path: "game.json" },
    { do: "startDocument", from: "plan" }, { do: "openDocument" }, { do: "writeSection", section: "s", was: { text: "" }, now: { text: "a", below: "" } },
    { do: "makeRule", section: "s", was: {}, now: {}, rule: "r", system: "game" }, { do: "linkSection", section: "s", system: null }, { do: "moveSection", section: "s", after: null }, { do: "removeSection", section: "s" },
  ];
  it.each(good)("lets $do through as it is", (action) => {
    expect(messageSchema.parse({ type: "action", id: 1, action })).toEqual({ type: "action", id: 1, action });
  });

  const bad: [string, unknown][] = [
    ["an unknown action", { do: "deleteEverything" }], ["a name every object has", { do: "constructor" }], ["no action", undefined],
    ["an id that is a path", { do: "approve", submission: "../../x" }], ["an extra field", { do: "finishNotes", force: true }],
    ["a number that is not one", { do: "move", system: "s", x: Number.NaN, y: 0 }], ["an archive of something else", { do: "archive", kind: "systems", id: "s" }],
    ["a path for the document", { do: "openDocument", path: "C:/secret.txt" }], ["proof through an edit", { do: "edit", changes: [{ type: "report_build", target: { wire: "w" }, build: "connected", files: [], testPassed: { at: "2026-01-01T00:00:00Z" } }] }],
    ["proof through an answer", { do: "edit", changes: [{ type: "add_problem", id: "p", kind: "look_into", title: "", detail: "", about: [], options: [{ label: "", result: "", changes: [{ type: "report_build", target: { wire: "w" }, build: "connected", files: [] }] }] }] }],
  ];
  it.each(bad)("refuses %s, says so, and does nothing", async (_name, action) => {
    const act = vi.fn();
    openPanel(context, fakeSession({ act }));
    await tabs[0]!.receive({ type: "action", id: 7, action });
    expect(act).not.toHaveBeenCalled();
    expect(tabs[0]!.sent).toEqual([{ type: "result", id: 7, ok: false, message: expect.stringContaining("nothing was changed") }]);
  });

  it.each([null, "ready", { type: "other" }, { type: "action", id: "1", action: { do: "finishNotes" } }])("ignores %j, which nobody waits for", async (message) => {
    const act = vi.fn();
    openPanel(context, fakeSession({ act }));
    await tabs[0]!.receive(message);
    expect(act).not.toHaveBeenCalled();
    expect(tabs[0]!.sent).toEqual([]);
  });

  it("passes on why an action was refused", async () => {
    openPanel(context, fakeSession({ act: async () => { throw new Error("The plan changed."); } }));
    await tabs[0]!.receive({ type: "action", id: 3, action: { do: "finishNotes" } });
    expect(tabs[0]!.sent).toEqual([{ type: "result", id: 3, ok: false, message: "The plan changed." }]);
  });
});

const emptyState: PanelState = { plan: null, folder: "game", claims: [], agents: [], outsideEdits: [] };
const fakeSession = (more: Partial<Session>): Session => ({
  root: "C:/game", state: async () => emptyState, act: async () => undefined, connectAgent: async () => undefined,
  onState: () => () => undefined, onDispose: () => undefined, dispose: async () => undefined, ...more,
});

it("is the only way to a person's actions", async () => {
  const files = (await readdir("src", { recursive: true })).map((name) => name.replaceAll("\\", "/")).filter((name) => name.endsWith(".ts") && !name.startsWith("webview/"));
  const using = async (words: RegExp) => {
    const code = await Promise.all(files.map((name) => readFile(join("src", name), "utf8")));
    return files.filter((_, i) => words.test(code[i]!)).sort();
  };
  expect(await using(/createHumanApi/)).toEqual(["core/humanApi.ts", "ext/session.ts"]);
  expect(await using(/\.act\(/)).toEqual(["ext/panel.ts"]);
});

describe("the tab", () => {
  it("lets only its own script run and only its own folder load", () => {
    openPanel(context, fakeSession({}));
    const { html, options } = tabs[0]!;
    const policy = /Content-Security-Policy" content="([^"]+)"/.exec(html)![1]!;
    const nonce = /<script nonce="([^"]+)"/.exec(html)![1]!;
    expect(policy).toBe(`default-src 'none'; script-src 'nonce-${nonce}' 'wasm-unsafe-eval'; connect-src http://superwire.test`);
    expect(html.match(/<script/g)).toHaveLength(1);
    expect((options.localResourceRoots as vscode.Uri[]).map((uri) => uri.fsPath)).toEqual(["C:/ext/dist"]);
  });

  it("opens once per game, and stops talking to a closed tab", async () => {
    let tell: (state: PanelState) => void = () => undefined;
    const stop = vi.fn();
    const session = fakeSession({ onState: (listener) => { tell = listener; return stop; } });
    openPanel(context, session);
    openPanel(context, session);
    expect(tabs).toHaveLength(1);
    expect(tabs[0]!.shown).toBe(1);
    tell(emptyState);
    expect(tabs[0]!.sent).toHaveLength(1);
    tabs[0]!.dispose();
    expect(stop).toHaveBeenCalledOnce();
    tell(emptyState);
    expect(tabs[0]!.sent).toHaveLength(1);
    openPanel(context, session);
    expect(tabs).toHaveLength(2);
  });

  it("says so when the plan cannot be read", async () => {
    openPanel(context, fakeSession({ state: async () => { throw new Error("The disk is asleep."); } }));
    await tabs[0]!.receive({ type: "ready" });
    expect(code.errors[0]).toContain("The disk is asleep.");
  });
});

// ---------- The extension ----------

describe("the extension", () => {
  const run = (name: string) => code.commands.get(name)!();
  const withPlan = async () => {
    const folder = await newFolder();
    const session = await createSession(folder);
    await session.act({ do: "createPlan", name: "Game", findNotes: false });
    await session.dispose();
    return folder;
  };
  const token = async (folder: string) => JSON.parse(await readFile(join(folder, ".superwire", "local", "connection.json"), "utf8")) as { port: number };
  const serves = async (folder: string) => fetch(`http://127.0.0.1:${(await token(folder)).port}/mcp`).then((reply) => reply.status, () => 0);

  it("offers only the commands it promises, and nothing to other extensions", () => {
    expect(activate(context)).toBeUndefined();
    expect([...code.commands.keys()].sort()).toEqual(manifest.contributes.commands.map((c) => c.command).sort());
    expect([...code.commands.keys()].sort()).toEqual(["superwire.connectAgent", "superwire.open"]);
  });

  it("lists what needs the person in the side bar, and opens a row on its own screen", async () => {
    const folder = await withPlan();
    const session = await createSession(folder);
    await session.act({ do: "edit", changes: [{ type: "add_system", id: "pets", name: "Pets", summary: "s", why: "w", when: "ship" }, { type: "add_rule", system: "pets", id: "r", text: "Equip 3" }] });
    await session.act({ do: "openProblem", input: { kind: "contradicts", title: "3 or 4?", detail: "", about: [{ system: "pets" }] } });
    const { no, id } = (await session.state()).plan!.problems.find((p) => p.title === "3 or 4?")!;
    await session.dispose();
    code.folders.push(asFolder(folder));
    activate(context);
    type Item = vscode.TreeItem & { iconPath: { id: string } };
    const bar = code.sideBar as { id: string; badge?: { value: number }; treeDataProvider: { getChildren(): { item: Item }[] } };
    expect(manifest.contributes.views.superwire.map((v) => v.id)).toEqual([bar.id]);
    await vi.waitFor(() => expect(bar.badge?.value).toBeGreaterThan(0), { timeout: 5000 });
    const items = bar.treeDataProvider.getChildren().map((row) => row.item);
    expect(items).toHaveLength(bar.badge!.value);
    const item = items.find((i) => i.label === `${no}. 3 or 4?`)!;
    expect(item.iconPath.id).toBe("error");
    const open = () => code.commands.get(item.command!.command)!(...item.command!.arguments!);
    await open();
    // The page gets the plan first, then the screen to show.
    expect(tabs[0]!.sent).toEqual([]);
    await tabs[0]!.receive({ type: "ready" });
    expect(tabs[0]!.sent.map((m) => m.type)).toEqual(["state", "go"]);
    await open();
    expect(tabs).toHaveLength(1);
    expect(tabs[0]!.sent.at(-1)).toEqual({ type: "go", route: { at: "problem", problem: id } });
    // The button above an editor passes that editor's address instead.
    const before = tabs[0]!.sent.length;
    await code.commands.get("superwire.open")!({ scheme: "file", path: "/x" });
    expect([tabs[0]!.shown, tabs[0]!.sent.length]).toEqual([2, before]);
  }, 30_000);

  it("asks for a folder when none is open, or none is on this computer", async () => {
    activate(context);
    await run("superwire.open");
    code.folders.push(asFolder("/repo", "vscode-vfs"));
    await run("superwire.connectAgent");
    expect(code.info).toHaveLength(2);
    expect(code.ran).toEqual(["workbench.action.files.openFolder", "workbench.action.files.openFolder"]);
    expect(tabs).toEqual([]);
  });

  it("asks which game when several folders are open, and gives each its own tab", async () => {
    const [one, two] = [await newFolder(), await newFolder()];
    code.folders.push(asFolder(one), asFolder(two));
    activate(context);
    code.pick = (items) => items[1];
    await run("superwire.open");
    code.pick = (items) => items[0];
    await run("superwire.open");
    await run("superwire.open");
    code.pick = () => undefined;
    await run("superwire.open");
    expect(tabs.map((tab) => tab.title)).toEqual([two, one].map((path) => `SuperWire: ${asFolder(path).name}`));
    await tabs[0]!.receive({ type: "ready" });
    expect(tabs[0]!.sent.at(-1)).toMatchObject({ type: "state", state: { plan: null, folder: asFolder(two).name } });
  });

  it("serves agents as soon as a folder with a plan opens, and stops when it is taken away", async () => {
    const [game, plain] = [await withPlan(), await newFolder()];
    code.folders.push(asFolder(game), asFolder(plain));
    activate(context);
    await vi.waitFor(async () => expect(await serves(game)).toBe(401), { timeout: 5000 });
    await run("superwire.open");
    code.foldersChanged!({ added: [], removed: [asFolder(game)] });
    await vi.waitFor(async () => expect(await serves(game)).toBe(0), { timeout: 5000 });
    expect(tabs[0]!.closed).toBe(true);
    code.foldersChanged!({ added: [asFolder(game)], removed: [] });
    await vi.waitFor(async () => expect(await serves(game)).toBe(401), { timeout: 5000 });
    await deactivate();
    expect(await serves(game)).toBe(0);
    expect(code.errors).toEqual([]);
  }, 30_000);
});

// ---------- The real page, its real rules for scripts, and a real game folder ----------

describe("the whole panel", () => {
  let browser: Browser | undefined;
  afterEach(() => browser?.close());

  async function show(tab: Tab): Promise<{ page: Page; errors: string[] }> {
    const [script, wasm] = await Promise.all([
      build({ entryPoints: ["src/webview/main.ts"], bundle: true, write: false, platform: "browser", format: "iife", target: "es2022", external: ["fs", "path"], loader: { ".css": "text" } }),
      readFile("node_modules/canvaskit-wasm/bin/canvaskit.wasm"),
    ]);
    const files: Record<string, [string, string | Buffer]> = { "/": ["text/html", tab.html], "/webview.js": ["text/javascript", script.outputFiles[0]!.text], "/canvaskit.wasm": ["application/wasm", wasm] };
    browser = await chromium.launch({ channel: "msedge", headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
    const errors: string[] = [];
    page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
    page.on("pageerror", (error) => errors.push(error.message));
    await page.exposeFunction("toExtension", (message: unknown) => tab.receive(message));
    await page.addInitScript(() => {
      let saved: unknown;
      Object.assign(window, { acquireVsCodeApi: () => ({
        getState: () => saved, setState: (next: unknown) => { saved = next; },
        postMessage: (message: unknown) => void (window as unknown as { toExtension(m: unknown): void }).toExtension(message),
      }) });
    });
    tab.onSent = (message) => void page.evaluate((m) => window.postMessage(m, "*"), message).catch(() => undefined);
    await page.route("**/*", (route) => {
      const found = files[new URL(route.request().url()).pathname];
      return found ? route.fulfill({ contentType: found[0], body: found[1] }) : route.fulfill({ status: 404 });
    });
    await page.goto("http://superwire.test/");
    return { page, errors };
  }

  it("makes a plan, shows an agent's work, and approves it with clicks", async () => {
    code.folders.push(asFolder(await newFolder()));
    activate(context);
    await code.commands.get("superwire.open")!();
    const { page, errors } = await show(tabs[0]!);
    await page.getByLabel("What's your game called?").fill("Pet Game");
    await page.getByRole("button", { name: "Create the plan" }).click();
    await page.getByRole("button", { name: "Open the map" }).click();
    await page.getByRole("heading", { name: "Your plan is empty" }).waitFor();

    const { port, token } = JSON.parse(await readFile(join(folders[0]!, ".superwire", "local", "connection.json"), "utf8")) as { port: number; token: string };
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
    const agent = new Client({ name: "claude-code", version: "1" });
    await agent.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    await agent.callTool({ name: "propose_change", arguments: { title: "Add pets", basedOn: {}, changes: [
      { type: "add_system", id: "pets", name: "Pets", summary: "Pets follow you", why: "Fun", when: "ship" }, { type: "add_rule", system: "pets", id: "equip", text: "Players equip 3 pets" },
    ] } });
    await agent.close();

    await page.getByRole("button", { name: /Add pets/ }).click();
    await page.getByRole("button", { name: "Approve 2 changes" }).click();
    await page.locator(".map.ready").waitFor({ state: "attached" });
    await vi.waitFor(async () => {
      const saved = JSON.parse(await readFile(join(folders[0]!, ".superwire", "systems", "pets.json"), "utf8")) as { rules: { text: string }[] };
      expect(saved.rules[0]!.text).toBe("Players equip 3 pets");
    }, { timeout: 5000 });
    expect(errors).toEqual([]);
  }, 60_000);
});
