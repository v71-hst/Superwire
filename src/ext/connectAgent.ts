import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { SuperWireError } from "../shared/types";
import type { Connection } from "./connection";
import { followLinks, planRulesFile, readText, writeWhole, type AgentKind } from "./rulesFile";

// Where the token goes, and why:
// - Claude Code: a "local" scope server in ~/.claude.json. Only this project loads it, and it is outside the game folder.
//   https://code.claude.com/docs/en/mcp#local-scope
// - Codex: http_headers in ~/.codex/config.toml. `codex mcp add` can only name an environment variable for a token,
//   which the person would have to set by hand for every game, so the file is edited directly.
//   https://learn.chatgpt.com/docs/extend/mcp
// .mcp.json and .codex/config.toml in the game folder are never used, because Git can track them.

export type Run = (program: string, args: string[], options: { cwd: string; input?: string }) => Promise<{ ok: boolean; output: string }>;

/** What connecting needs to know about this computer. Tests hand in a temporary one. */
export interface Computer {
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
  /** The copy of Claude Code inside its VS Code extension, used when none is on the PATH. */
  bundledClaude?: string;
  run: Run;
}

export interface ConnectPlan {
  title: string;
  /** Everything that will change, with the token hidden. */
  detail: string;
  confirm: string;
  done: string;
  apply(): Promise<void>;
}

const HIDDEN = "<private key, hidden>";
/** The first Claude Code that can read a server from stdin, which keeps the token off the command line. */
const CLAUDE_READS_STDIN = [2, 1, 327];

/** Shows the person what will change, and connects the agent if they agree. */
export async function connectAgent(agent: AgentKind, root: string, connection: Connection): Promise<void> {
  // Loaded here so everything else in this file can be tested without VS Code.
  const vscode = await import("vscode");
  const extension = vscode.extensions.getExtension("anthropic.claude-code");
  const program = process.platform === "win32" ? "claude.exe" : "claude";
  const plan = await planConnect(agent, root, connection, {
    platform: process.platform,
    home: homedir(),
    env: process.env,
    bundledClaude: extension && join(extension.extensionPath, "resources", "native-binary", program),
    run: runProgram,
  });

  const answer = await vscode.window.showInformationMessage(plan.title, { modal: true, detail: plan.detail }, plan.confirm);
  if (answer !== plan.confirm) return;
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `${plan.confirm}...` }, () => plan.apply());
  void vscode.window.showInformationMessage(plan.done);
}

/** Works out every change and refuses early if one cannot be made. Writes nothing until apply() is called. */
export async function planConnect(agent: AgentKind, root: string, connection: Connection, computer: Computer): Promise<ConnectPlan> {
  const rules = await planRulesFile(agent, root);
  const server = { name: serverName(root, computer.platform), url: `http://127.0.0.1:${connection.port}/mcp`, token: connection.token };
  const settings = agent === "claude" ? await planClaude(root, server, computer) : await planCodex(root, server, computer);
  const label = agent === "claude" ? "Claude" : "Codex";
  const rulesLine = {
    create: `This file will be made, with a short section telling ${label} how to use the game plan:`,
    add: "A short section on how to use the game plan will be added to the end of this file. The rest stays as it is:",
    update: "The SuperWire section in this file will be updated. The rest stays as it is:",
    none: "This file already has the SuperWire section and will not change:",
  }[rules.change];

  return {
    title: `Connect ${label} to this game?`,
    detail: `${settings.detail}\n\n${rulesLine}\n${rules.file}`,
    confirm: `Connect ${label}`,
    done: `${label} is connected. Start a new ${label} session in this game's folder to use the game plan.`,
    async apply() {
      await settings.apply();
      await rules.apply();
    },
  };
}

interface Server {
  name: string;
  url: string;
  token: string;
}

interface SettingsEdit {
  detail: string;
  apply(): Promise<void>;
}

/**
 * One name per game folder. Codex keeps every game in one file, and Claude Code shares one entry between all
 * folders of a Git repository, so a fixed name would make two games overwrite each other.
 */
export function serverName(root: string, platform: NodeJS.Platform = process.platform): string {
  const full = resolve(root);
  const words = basename(full).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 20).replace(/-+$/, "");
  const code = createHash("sha256").update(platform === "win32" ? full.toLowerCase() : full).digest("hex").slice(0, 6);
  return `superwire-${words || "game"}-${code}`;
}

// ---------- Claude Code ----------

async function planClaude(root: string, server: Server, computer: Computer): Promise<SettingsEdit> {
  const programs = await findClaude(computer);
  if (programs.length === 0) {
    throw new SuperWireError("not_found", "Claude Code was not found on this computer. Install it or its VS Code extension, restart VS Code, then connect again.");
  }
  const custom = computer.env.CLAUDE_CONFIG_DIR;
  const file = await followLinks(join(custom || computer.home, ".claude.json"));
  await refuseIfGitCanTrack(file, root, computer);
  // Claude Code keeps copies of that file here.
  await refuseIfGitCanTrack(join(custom || join(computer.home, ".claude"), "backups", ".claude.json.backup.1"), root, computer);

  const entry = (token: string): ClaudeEntry => ({ type: "http", url: server.url, headers: { Authorization: `Bearer ${token}` } });
  return {
    detail: [
      "Claude Code's own \"claude mcp\" command will add this private connection, for this project only (or its whole Git repository), to:",
      file,
      "",
      `"${server.name}": ${JSON.stringify(entry(HIDDEN), null, 2)}`,
      "",
      "An earlier connection with the same name is replaced. No other setting changes.",
    ].join("\n"),
    async apply() {
      const earlier = await claudeEntries(file, server.name);
      const { program, readsStdin } = await pickClaude(programs, root, computer);
      const run = (args: string[], input?: string) => computer.run(program, ["mcp", ...args], { cwd: root, input });
      const remove = (name: string) => run(["remove", "--scope", "local", name]);
      const save = (name: string, value: ClaudeEntry) => readsStdin
        ? run(["add-json", "--scope", "local", name, "-"], JSON.stringify(value))
        : run(["add", "--transport", "http", "--scope", "local", name, value.url, ...Object.entries(value.headers).flatMap(([header, text]) => ["--header", `${header}: ${text}`])]);
      const failed = (output: string, earlierNow: string) => {
        const said = output.replaceAll(server.token, HIDDEN).trim().slice(0, 400);
        return new SuperWireError("invalid", `Claude Code could not save the connection.${earlierNow} ${said ? `It said: ${said}` : "Check that it starts in a terminal, then try again."}`);
      };

      if (earlier.size > 0) {
        // Claude Code cannot replace a connection, only remove and add. Whatever stops it from adding would also stop
        // the earlier one from being put back, so adding is tried under another name while that one is still there.
        const trial = `${server.name}-trial`;
        await remove(trial); // Left behind if VS Code was closed halfway.
        const tried = await save(trial, entry(server.token));
        await remove(trial);
        if (!tried.ok) throw failed(tried.output, EARLIER_KEPT);
      }

      // Removing fails when there is none, which is fine.
      const removed = await remove(server.name);
      const added = await save(server.name, entry(server.token));
      if (added.ok) return;
      if (earlier.size === 0 && !removed.ok) throw failed(added.output, "");

      // The file is asked, because a program stopped at its time limit may have done its work or not.
      const left = await claudeEntries(file, server.name).catch(() => new Map<string, ClaudeEntry>());
      const lost = [...earlier].find(([project]) => !left.has(project))?.[1];
      const kept = lost ? (await save(server.name, lost)).ok : left.size > 0;
      throw failed(added.output, kept ? EARLIER_KEPT : " Your earlier connection was removed and could not be put back, so Claude cannot reach this game until you connect again.");
    },
  };
}

const EARLIER_KEPT = " Your earlier connection is still in place.";

const claudeEntrySchema = z.looseObject({ type: z.literal("http"), url: z.string(), headers: z.record(z.string(), z.string()) });
type ClaudeEntry = z.infer<typeof claudeEntrySchema>;
const claudeFileSchema = z.looseObject({
  projects: z.record(z.string(), z.looseObject({ mcpServers: z.record(z.string(), z.unknown()).optional() })).optional(),
});

/** The connections with this name in Claude Code's settings, by project folder. Only reads. */
async function claudeEntries(file: string, name: string): Promise<Map<string, ClaudeEntry>> {
  const found = new Map<string, ClaudeEntry>();
  try {
    const text = await readText(file);
    if (text === null) return found;
    const { projects = {} } = claudeFileSchema.parse(JSON.parse(text.replace(/^\uFEFF/, "")));
    for (const [project, { mcpServers = {} }] of Object.entries(projects)) {
      const entry = claudeEntrySchema.safeParse(mcpServers[name]);
      if (entry.success) found.set(project, entry.data);
    }
    return found;
  } catch {
    throw new SuperWireError("invalid", "SuperWire could not read Claude Code's settings, so nothing was changed. Check that Claude Code still starts, then connect again.");
  }
}

/** Every Claude Code on this computer, the one a terminal would start first. */
async function findClaude(computer: Computer): Promise<string[]> {
  const windows = computer.platform === "win32";
  const others = [join(computer.home, ".local", "bin", windows ? "claude.exe" : "claude"), computer.bundledClaude];
  // npm on Windows puts a .cmd file on the PATH, which only a shell can start. The real program sits beside it.
  if (windows) others.unshift(...searchFolders(computer).map((folder) => join(folder, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe")));
  const found = await Promise.all([await findProgram("claude", computer), ...others].map((file) => firstFile([file ?? undefined])));
  return [...new Set(found.filter((file) => file !== null))];
}

/** Prefers one that keeps the token off the command line, where other programs could see it for a moment. They all share one settings file. */
async function pickClaude(programs: string[], cwd: string, computer: Computer): Promise<{ program: string; readsStdin: boolean }> {
  for (const program of programs) {
    const version = await computer.run(program, ["--version"], { cwd });
    if (version.ok && atLeast(version.output, CLAUDE_READS_STDIN)) return { program, readsStdin: true };
  }
  return { program: programs[0]!, readsStdin: false };
}

function atLeast(output: string, wanted: number[]): boolean {
  const found = /(\d+)\.(\d+)\.(\d+)/.exec(output)?.slice(1).map(Number) ?? [0];
  for (const [index, part] of wanted.entries()) {
    const difference = (found[index] ?? 0) - part;
    if (difference !== 0) return difference > 0;
  }
  return true;
}

// ---------- Codex ----------

async function planCodex(root: string, server: Server, computer: Computer): Promise<SettingsEdit> {
  const folder = computer.env.CODEX_HOME || join(computer.home, ".codex");
  const file = await followLinks(join(folder, "config.toml"));
  await refuseIfGitCanTrack(file, root, computer);
  const before = await readText(file);
  withCodexServer(before ?? "", server); // Refuses now, before the person is asked, if the file cannot be edited safely.

  return {
    detail: [
      before === null ? "Codex's settings file will be made with this private connection:" : "This private connection will be added to Codex's settings, or updated if it is there. No other setting changes:",
      file,
      "",
      codexEntry({ ...server, token: HIDDEN }).join("\n"),
      "",
      "Codex lists this connection in every folder. It only works while this game is open in VS Code.",
    ].join("\n"),
    async apply() {
      // Read again: Codex may have saved its settings while the question was open.
      const now = await readText(file);
      const next = withCodexServer(now ?? "", server);
      if (next === now) return;
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      await writeWhole(file, next, 0o600);
    },
  };
}

function codexEntry(server: Server): string[] {
  return [
    `[mcp_servers.${server.name}]`,
    `url = ${JSON.stringify(server.url)}`,
    `http_headers = { "Authorization" = ${JSON.stringify(`Bearer ${server.token}`)} }`,
  ];
}

/**
 * Adds one server to config.toml, or updates its address and token. The text is edited line by line, because
 * parsing and rewriting it would lose the person's comments and layout.
 */
export function withCodexServer(text: string, server: Server): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  // Split on \n only: a \r stays on its own line, so untouched lines come back exactly as they were.
  const lines = text.split("\n");
  const inString = linesInsideStrings(lines);
  const isTable = (index: number) => !inString[index] && /^\s*\[/.test(lines[index] ?? "");
  const own = new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*(["']?)${server.name}\\1\\s*(\\.\\s*http_headers\\s*)?\\]`);
  const unsafe = new SuperWireError("invalid", "Codex's settings file is written in a way SuperWire cannot safely change, so it was left alone. "
    + `In Codex's config.toml, write each server as its own [mcp_servers.name] table and remove any "${server.name}" entry, then connect again.`);

  const kept: string[] = [];
  let at: "elsewhere" | "server" | "headers" = "elsewhere";
  let found = false;
  let top = true;
  for (const [index, line] of lines.entries()) {
    if (isTable(index)) {
      top = false;
      const match = own.exec(line);
      at = !match ? "elsewhere" : match[2] ? "headers" : "server";
      if (at === "server") {
        if (found) throw unsafe;
        found = true;
        kept.push(line, ...codexEntry(server).slice(1).map((added) => added + eol.slice(0, -1)));
        continue;
      }
    } else if (!inString[index] && !/^\s*#/.test(line)) {
      if (top && /^\s*(["']?)mcp_servers\1\s*[=.]/.test(line)) throw unsafe;
      if (at === "elsewhere" && new RegExp(`^\\s*(["']?)${server.name}\\1\\s*[=.]`).test(line)) throw unsafe;
      // "enabled" goes too: someone who switched it off and now asks to connect wants it on.
      if (at === "server" && /^\s*(["']?)(url|http_headers|enabled)\1\s*[=.]/.test(line)) {
        if (/^\s*(["']?)http_headers\1\s*=\s*\{[^}]*$/.test(line)) throw unsafe;
        continue;
      }
    }
    // A separate headers table would clash with the http_headers line. Blank lines and comments in it can stay.
    if (at === "headers" && line.trim() !== "" && !/^\s*#/.test(line)) continue;
    kept.push(line);
  }
  if (inString[lines.length]) throw unsafe;
  if (found) return kept.join("\n");

  const body = text === "" || text === "\uFEFF" ? text : text.replace(/(\r?\n)*$/, "") + eol + eol;
  return body + codexEntry(server).join(eol) + eol;
}

/** Marks lines that start inside a multi-line TOML string. The extra last item says whether one is still open at the end. */
function linesInsideStrings(lines: string[]): boolean[] {
  const inside: boolean[] = [];
  let open: string | null = null;
  for (const line of lines) {
    inside.push(open !== null);
    let rest = line;
    while (rest !== "") {
      if (open) {
        const close = open === '"""' ? /^(?:\\.|[^\\])*?"""+/.exec(rest) : /^.*?'''+/.exec(rest);
        if (!close) break;
        rest = rest.slice(close[0].length);
        open = null;
      } else {
        const next = /^(?:[^"'#]|"(?!"")(?:\\.|[^"\\])*"|'(?!'')[^']*')*("""|''')/.exec(rest);
        if (!next) break;
        open = next[1] ?? null;
        rest = rest.slice(next[0].length);
      }
    }
  }
  inside.push(open !== null);
  return inside;
}

// ---------- Keeping the token away from Git ----------

/** Some people keep their settings folders in Git. The token must not end up there. */
async function refuseIfGitCanTrack(file: string, root: string, computer: Computer): Promise<void> {
  const { folder, target } = await realPlace(file);
  const fromGame = relative(await realpath(root), folder);
  const inGame = fromGame === "" || (!fromGame.startsWith("..") && !isAbsolute(fromGame));
  if (!inGame) {
    if (!(await insideGit(folder))) return;
    const git = await findProgram("git", computer);
    // Exit code 0 means the file is ignored and not already tracked.
    if (git && (await computer.run(git, ["check-ignore", "--quiet", target], { cwd: folder })).ok) return;
  }
  throw new SuperWireError("invalid", `Git could pick up the private key if it were saved in ${file}. ${inGame
    ? "Move the agent's settings out of the game folder, then connect again."
    : "Add that file to the .gitignore of the folder it is in, then connect again."}`);
}

/** Follows links in the part of the path that exists, since Git only knows the real one. */
async function realPlace(file: string): Promise<{ folder: string; target: string }> {
  for (let at = dirname(file); ; at = dirname(at)) {
    const real = await realpath(at).catch(() => null);
    if (real || dirname(at) === at) return { folder: real ?? at, target: join(real ?? at, relative(at, file)) };
  }
}

async function insideGit(folder: string): Promise<boolean> {
  for (let at = folder; ; at = dirname(at)) {
    if (await stat(join(at, ".git")).then(() => true, () => false)) return true;
    if (dirname(at) === at) return false;
  }
}

// ---------- Running programs ----------

/** Only full paths, so a program planted in the game folder is never started by mistake. */
function searchFolders(computer: Computer): string[] {
  return (computer.env.PATH ?? "").split(computer.platform === "win32" ? ";" : ":").filter((folder) => isAbsolute(folder));
}

function findProgram(name: string, computer: Computer): Promise<string | null> {
  const file = computer.platform === "win32" ? `${name}.exe` : name;
  return firstFile(searchFolders(computer).map((folder) => join(folder, file)));
}

async function firstFile(candidates: (string | undefined)[]): Promise<string | null> {
  for (const file of candidates) {
    if (file && await stat(file).then((info) => info.isFile(), () => false)) return file;
  }
  return null;
}

/** Starts a program directly, never through a shell. Its arguments are left out of every error, as they can hold the token. */
export const runProgram: Run = (program, args, { cwd, input }) =>
  new Promise((done) => {
    const child = execFile(program, args, { cwd, timeout: 30_000, windowsHide: true, shell: false }, (error, stdout, stderr) => {
      done({ ok: error === null, output: `${stdout}\n${stderr}`.trim() });
    });
    // The program may close its input early. Its exit code says what went wrong.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
