import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { planConnect, runProgram, serverName, withCodexServer, type Computer } from "../src/ext/connectAgent";
import { loadConnection } from "../src/ext/connection";
import { planRulesFile, withSection } from "../src/ext/rulesFile";
import { SuperWireError, type Store } from "../src/shared/types";

const TOKEN = "t0ken_".repeat(8);
const connection = { port: 27431, token: TOKEN };
const windows = process.platform === "win32";

let base: string;
let root: string;
let home: string;
let calls: { program: string; args: string[]; cwd: string; input?: string }[];

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "superwire-connect-")));
  root = join(base, "Pet Game");
  home = join(base, "home");
  await mkdir(root);
  await mkdir(home);
  calls = [];
});
afterEach(() => rm(base, { recursive: true, force: true }));

/** A computer whose Claude Code is a stand-in that records how it was called. */
async function computer(options: { version?: string; addFails?: string; claude?: boolean; env?: NodeJS.ProcessEnv } = {}): Promise<Computer> {
  const bin = join(base, "bin");
  await mkdir(bin, { recursive: true });
  if (options.claude !== false) await writeFile(join(bin, windows ? "claude.exe" : "claude"), "");
  return {
    platform: process.platform,
    home,
    env: { PATH: bin, ...options.env },
    async run(program, args, { cwd, input }) {
      calls.push({ program, args, cwd, input });
      if (args[0] === "--version") return { ok: true, output: `${options.version ?? "2.1.358"} (Claude Code)` };
      if (args[1] === "remove") return { ok: false, output: "No MCP server with that name" };
      return options.addFails ? { ok: false, output: options.addFails } : { ok: true, output: "" };
    },
  };
}

const read = (...path: string[]) => readFile(join(...path), "utf8");

describe("connecting Claude", () => {
  it("writes nothing until the person agrees, and hides the token in what they see", async () => {
    const plan = await planConnect("claude", root, connection, await computer());
    expect(plan.detail).toContain(join(home, ".claude.json"));
    expect(plan.detail).toContain("http://127.0.0.1:27431/mcp");
    expect(plan.detail).toContain(join(root, "CLAUDE.md"));
    expect(JSON.stringify(plan)).not.toContain(TOKEN);
    expect(calls).toEqual([]);
    expect(await readdir(root)).toEqual([]);
    expect(await readdir(home)).toEqual([]);
  });

  it("sends the token through stdin when Claude Code can read it there", async () => {
    await (await planConnect("claude", root, connection, await computer({ version: "2.1.327" }))).apply();
    const add = calls.at(-1);
    expect(add?.args).toEqual(["mcp", "add-json", "--scope", "local", serverName(root), "-"]);
    expect(add?.cwd).toBe(root);
    expect(JSON.parse(add?.input ?? "")).toEqual({ type: "http", url: "http://127.0.0.1:27431/mcp", headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(JSON.stringify(calls.map((call) => call.args))).not.toContain(TOKEN);
    expect(await read(root, "CLAUDE.md")).toContain("get_overview");
  });

  it("uses the --header form on an older Claude Code", async () => {
    await (await planConnect("claude", root, connection, await computer({ version: "2.1.326" }))).apply();
    expect(calls.at(-1)?.args).toEqual(["mcp", "add", "--transport", "http", "--scope", "local", serverName(root), "http://127.0.0.1:27431/mcp", "--header", `Authorization: Bearer ${TOKEN}`]);
  });

  it("picks a newer Claude Code over an older one that comes first, to keep the token off the command line", async () => {
    const base = await computer(), bundled = join(home, "bundled-claude");
    await writeFile(bundled, "");
    const plan = await planConnect("claude", root, connection, {
      ...base, bundledClaude: bundled,
      run: (program, args, options) => program !== bundled && args[0] === "--version"
        ? Promise.resolve({ ok: true, output: "2.1.215 (Claude Code)" }) : base.run(program, args, options),
    });
    await plan.apply();
    expect(calls.at(-1)).toMatchObject({ program: bundled, args: expect.arrayContaining(["add-json"]) });
    expect(JSON.stringify(calls.map((call) => call.args))).not.toContain(TOKEN);
  });

  it("keeps the token out of the error and leaves CLAUDE.md alone when Claude Code fails", async () => {
    const plan = await planConnect("claude", root, connection, await computer({ addFails: `bad header Bearer ${TOKEN}` }));
    const error = await plan.apply().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SuperWireError);
    expect(String(error)).toContain("bad header");
    expect(String(error)).not.toContain(TOKEN);
    expect(await readdir(root)).toEqual([]);
  });

  describe("again", () => {
    const old = { type: "http", url: "http://127.0.0.1:25000/mcp", headers: { Authorization: `Bearer ${"older_".repeat(8)}` }, timeout: 5 };

    /** A stand-in that keeps connections in the settings file, as the real one does. refuse says which adds fail. */
    async function reconnect(refuse: (name: string, adds: number) => boolean) {
      const file = join(home, ".claude.json");
      const name = serverName(root);
      const settings = async () => JSON.parse(await read(file)) as { projects: Record<string, { mcpServers: Record<string, unknown> }> };
      await writeFile(file, JSON.stringify({ theme: "dark", projects: { [root]: { mcpServers: { other: { command: "x" }, [name]: old } } } }));
      let adds = 0;
      const plan = await planConnect("claude", root, connection, {
        ...(await computer()),
        async run(_program, args, { input }) {
          if (args[0] === "--version") return { ok: true, output: "2.1.358 (Claude Code)" };
          const now = await settings();
          const servers = now.projects[root]!.mcpServers;
          const target = args[4]!;
          if (args[1] === "remove") {
            if (!(target in servers)) return { ok: false, output: "No MCP server with that name" };
            delete servers[target];
          } else {
            if (refuse(target, ++adds)) return { ok: false, output: `The file is locked ${input}` };
            if (target in servers) return { ok: false, output: "already exists" };
            servers[target] = JSON.parse(input ?? "");
          }
          await writeFile(file, JSON.stringify(now));
          return { ok: true, output: "" };
        },
      });
      const error: unknown = await plan.apply().then(() => null, (e: unknown) => e);
      const { other, ...servers } = (await settings()).projects[root]!.mcpServers;
      expect(other).toEqual({ command: "x" });
      expect(String(error)).not.toContain(TOKEN);
      return { error, servers, name };
    }

    it("replaces the earlier connection and leaves nothing else behind", async () => {
      const { error, servers, name } = await reconnect(() => false);
      expect(error).toBeNull();
      expect(servers).toEqual({ [name]: { type: "http", url: "http://127.0.0.1:27431/mcp", headers: { Authorization: `Bearer ${TOKEN}` } } });
    });

    it("keeps the earlier connection when Claude Code cannot add any", async () => {
      const { error, servers, name } = await reconnect(() => true);
      expect(String(error)).toMatch(/locked/);
      expect(String(error)).toContain("still in place");
      expect(servers).toEqual({ [name]: old });
    });

    it("puts the earlier connection back when only the last step fails", async () => {
      const { error, servers, name } = await reconnect((_, adds) => adds === 2);
      expect(String(error)).toContain("still in place");
      expect(servers).toEqual({ [name]: old });
    });

    it("says so when the earlier connection is lost", async () => {
      const { error, servers } = await reconnect((_, adds) => adds >= 2);
      expect(String(error)).toContain("could not be put back");
      expect(servers).toEqual({});
    });
  });

  it("changes nothing when Claude Code's settings cannot be read", async () => {
    await writeFile(join(home, ".claude.json"), "{ half");
    const plan = await planConnect("claude", root, connection, await computer());
    await expect(plan.apply()).rejects.toThrow(/nothing was changed/);
    expect(calls).toEqual([]);
  });

  it("says what to do when Claude Code is missing, and never runs one found in the game folder", async () => {
    await writeFile(join(root, windows ? "claude.exe" : "claude"), "");
    const missing = await computer({ claude: false, env: { PATH: windows ? ".;" : ".:" } });
    await expect(planConnect("claude", root, connection, missing)).rejects.toThrow(/Install it/);
  });
});

describe("connecting Codex", () => {
  const server = (name = "superwire-pet-game-abc123", token = TOKEN) => ({ name, url: "http://127.0.0.1:27431/mcp", token });

  it("adds each game under its own name and keeps every other line", async () => {
    const mine = '# my settings\r\nmodel = "x"\r\n\r\n[mcp_servers.other]\r\ncommand = "npx" # keep\r\n';
    await mkdir(join(home, ".codex"));
    await writeFile(join(home, ".codex", "config.toml"), mine);
    const second = join(base, "Tower Game");
    await mkdir(second);

    const plan = await planConnect("codex", root, connection, await computer());
    expect(plan.detail).not.toContain(TOKEN);
    expect(await read(home, ".codex", "config.toml")).toBe(mine);
    await plan.apply();
    await (await planConnect("codex", second, { port: 28000, token: "other_".repeat(8) }, await computer())).apply();

    const after = await read(home, ".codex", "config.toml");
    expect(after.startsWith(mine)).toBe(true);
    expect(after).toContain(`[mcp_servers.${serverName(root)}]\r\nurl = "http://127.0.0.1:27431/mcp"\r\nhttp_headers = { "Authorization" = "Bearer ${TOKEN}" }\r\n`);
    expect(after).toContain(`[mcp_servers.${serverName(second)}]\r\nurl = "http://127.0.0.1:28000/mcp"`);
    expect(await read(root, "AGENTS.md")).toContain("submit_report");
    expect(await readdir(join(home, ".codex"))).toEqual(["config.toml"]);
  });

  it("updates its own entry in place, keeping the person's additions, and settles", () => {
    const old = withCodexServer('a = 1\n', server(undefined, "old"))
      .replace("[mcp_servers.superwire", "# note\n[mcp_servers.superwire") + "enabled = false\ntool_timeout_sec = 90\n\n[mcp_servers.superwire-pet-game-abc123.tools.claim]\napproval_mode = \"approve\"\n\n[other]\nurl = \"keep\"\n";
    const next = withCodexServer(old, server());
    expect(next).not.toContain('"Bearer old"');
    expect(next).not.toContain("enabled = false");
    for (const kept of ["# note", "tool_timeout_sec = 90", 'approval_mode = "approve"', 'url = "keep"']) expect(next).toContain(kept);
    expect(next.match(/^url = "http/gm)).toHaveLength(1);
    expect(withCodexServer(next, server())).toBe(next);
  });

  it("replaces a separate headers table instead of defining the headers twice", () => {
    const next = withCodexServer('[mcp_servers."superwire-pet-game-abc123"]\nurl = "u"\n[mcp_servers."superwire-pet-game-abc123".http_headers]\nAuthorization = "Bearer old"\n[z]\nb = 2\n', server());
    expect(next).toBe(`[mcp_servers."superwire-pet-game-abc123"]\nurl = "http://127.0.0.1:27431/mcp"\nhttp_headers = { "Authorization" = "Bearer ${TOKEN}" }\n[z]\nb = 2\n`);
  });

  it("is not fooled by text inside a multi-line string", () => {
    const text = 'instructions = """\n[mcp_servers.superwire-pet-game-abc123]\nmcp_servers = "no"\n"""\n';
    expect(withCodexServer(text, server()).startsWith(`${text}\n[mcp_servers.`)).toBe(true);
  });

  it.each([
    ["servers in one inline table", 'mcp_servers = { a = { url = "u" } }\n'],
    ["our name as a key", "[mcp_servers]\nsuperwire-pet-game-abc123 = { url = 'u' }\n"],
    ["an unfinished string", 'a = """\nb\n'],
  ])("refuses rather than break a file with %s", (_, text) => {
    expect(() => withCodexServer(text, server())).toThrow(/left alone/);
  });
});

describe("keeping the token out of Git", () => {
  it("refuses a settings folder that Git tracks, unless the file is ignored", async () => {
    const dotfiles = join(home, ".codex");
    await mkdir(dotfiles);
    execFileSync("git", ["init", "-q", dotfiles]);
    const real: Computer = { ...(await computer()), env: process.env, home, run: runProgram };
    real.env = { ...process.env, PATH: process.env.PATH, CODEX_HOME: dotfiles };
    await expect(planConnect("codex", root, connection, real)).rejects.toThrow(/\.gitignore/);
    await writeFile(join(dotfiles, ".gitignore"), "config.toml\n");
    await expect(planConnect("codex", root, connection, real)).resolves.toBeDefined();
  });

  it("refuses settings kept inside the game folder", async () => {
    const inside = await computer({ env: { CODEX_HOME: join(root, ".codex") } });
    await expect(planConnect("codex", root, connection, inside)).rejects.toThrow(/out of the game folder/);
  });
});

describe("the rules file", () => {
  it("adds its section after what is there, then replaces only that section", async () => {
    await writeFile(join(root, "CLAUDE.md"), "# My game\r\n\r\nBe kind.\r\n");
    const first = await planRulesFile("claude", root);
    expect(first.change).toBe("add");
    await first.apply();
    const added = await read(root, "CLAUDE.md");
    expect(added.startsWith("# My game\r\n\r\nBe kind.\r\n\r\n<!-- superwire:start -->\r\n")).toBe(true);
    expect(added.replaceAll("\r\n", "")).not.toContain("\n");
    expect((await planRulesFile("claude", root)).change).toBe("none");

    await writeFile(join(root, "CLAUDE.md"), `${added.replace("Read first", "Old words")}\r\n## After\r\n`);
    const second = await planRulesFile("claude", root);
    expect(second.change).toBe("update");
    await second.apply();
    expect(await read(root, "CLAUDE.md")).toBe(`${added}\r\n## After\r\n`);
  });

  it("refuses broken markers and files that are not UTF-8, without touching them", async () => {
    expect(() => withSection("a\n<!-- superwire:start -->\nb\n")).toThrow(/broken/);
    const odd = Buffer.from("\uFEFF# My game", "utf16le");
    await writeFile(join(root, "AGENTS.md"), odd);
    await expect(planRulesFile("codex", root)).rejects.toThrow(/UTF-8/);
    expect(await readFile(join(root, "AGENTS.md"))).toEqual(odd);
  });

  it("writes where Codex will read it when an override file is used", async () => {
    await writeFile(join(root, "AGENTS.override.md"), "Mine.\n");
    expect((await planRulesFile("codex", root)).file).toBe(join(root, "AGENTS.override.md"));
  });
});

describe("the server name", () => {
  it("differs for two folders with the same name and stays short and safe", () => {
    const one = serverName(join(base, "a", "Pet  Game! with a very long name"));
    const two = serverName(join(base, "b", "Pet  Game! with a very long name"));
    expect(one).not.toBe(two);
    for (const name of [one, two, serverName(join(base, "ゲーム"))]) expect(name).toMatch(/^superwire-[a-z0-9-]{1,20}-[0-9a-f]{6}$/);
  });
});

describe("loadConnection", () => {
  function store(saved: Record<string, unknown> = {}, exists = true, folder = root): Store {
    const refuse = () => { throw new Error("not used"); };
    return {
      root: folder, exists: async () => exists,
      readLocal: async <T>(name: string, fallback: T) => (name in saved ? (saved[name] as T) : fallback),
      writeLocal: async (name, value) => { saved[name] = value; },
      create: refuse, load: refuse, update: refuse, archive: refuse, outsideEdits: refuse,
      acceptOutsideEdit: refuse, revertOutsideEdit: refuse, onChange: refuse, dispose: refuse,
    };
  }

  it("makes a port and token once, keeps them, and has Git ignore them first", async () => {
    const saved = {};
    const first = await loadConnection(store(saved));
    expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await loadConnection(store(saved))).toEqual(first);
    expect(await read(root, ".superwire", "local", ".gitignore")).toBe("*\n");
  });

  it("keeps the port even while something is using it", async () => {
    const saved = {};
    const first = await loadConnection(store(saved));
    const other = createServer();
    await new Promise<void>((ready) => other.listen(first.port, "127.0.0.1", ready));
    try {
      expect(await loadConnection(store(saved))).toEqual(first);
    } finally {
      await new Promise((closed) => other.close(closed));
    }
  });

  it("replaces only the damaged part", async () => {
    const fixed = await loadConnection(store({ "connection.json": { root, port: 27431, token: "" } }));
    expect(fixed.port).toBe(27431);
    expect(fixed.token).toHaveLength(43);
  });

  it("gives a copied folder its own port and token, and leaves the original's alone", async () => {
    const saved: Record<string, unknown> = {};
    const first = await loadConnection(store(saved));
    const copy = join(base, "Pet Game copy");
    await mkdir(copy);
    const copied = structuredClone(saved);
    const second = await loadConnection(store(copied, true, copy));
    expect(second.port).not.toBe(first.port);
    expect(second.token).not.toBe(first.token);
    expect(await loadConnection(store(copied, true, copy))).toEqual(second);
    expect(await loadConnection(store(saved))).toEqual(first);
  });

  it("keeps the connection when the same folder is opened through a link", async () => {
    const saved = {};
    const first = await loadConnection(store(saved));
    const link = join(base, "link");
    await symlink(root, link, "junction");
    expect(await loadConnection(store(saved, true, link))).toEqual(first);
  });

  it("does nothing before there is a plan", async () => {
    await expect(loadConnection(store({}, false))).rejects.toThrow(/game plan/);
    expect(await readdir(root)).toEqual([]);
  });
});
