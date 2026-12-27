import { readdirSync, readFileSync } from "node:fs";
import { request, type IncomingHttpHeaders } from "node:http";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import manifest from "../package.json";
import { startMcpServer } from "../src/mcp/server";
import { SuperWireError, type AgentApi, type AgentIdentity, type Claim, type Plan, type Submission } from "../src/shared/types";

const TOOLS = ["get_overview", "open_system", "read_document", "whats_left", "claim", "propose_change", "submit_report", "trace_design", "sort_notes"];
const TOKEN = "correct-token";

const cleanUp: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const step of cleanUp.splice(0).reverse()) await step();
});

function testPlan(): Plan {
  const part = { status: "active" as const, build: "not_made" as const, files: [] };
  return {
    game: { rev: 1, name: "Merge Pets", pitch: "Hatch and merge pets.", rules: [] },
    systems: [
      { id: "pets", rev: 4, name: "Pets", when: "ship", status: "active", summary: "", why: "", ideas: [], rules: [{ id: "merge", text: "Three merge into one", ...part }] },
      { id: "coins", rev: 1, name: "Gold Coins", when: "ship", status: "active", summary: "", why: "", ideas: [], rules: [{ id: "earn", text: "Pets earn coins", ...part }] },
    ],
    wires: [{ id: "pets-coins", rev: 2, from: "pets", to: "coins", effect: "gives", label: "earn", ...part }],
    lessons: [{ id: "lag", rev: 1, appliesTo: "game", failed: "Lag", why: "Parts", instead: "Numbers", by: "x", at: "2026-01-01T00:00:00Z" }],
    problems: [],
    walkthroughs: [{ id: "loop", rev: 1, name: "Main loop", steps: [{ system: "pets", what: "Merge" }, { system: "coins", what: "Earn" }] }],
    sections: [], submissions: [], layout: {},
    notes: [{ id: "n1", text: "Pets glow", source: "old.md" }, { id: "n2", text: "Coins spin", source: "old.md" }],
  };
}

const saved = (more: Partial<Submission>): Submission =>
  ({ id: "s", kind: "change", by: "claude-code", at: "2026-01-02T00:00:00Z", title: "x", basedOn: {}, changes: [], replaces: {}, lookAt: [], status: "waiting", ...more });

type Sent = { who: AgentIdentity; system?: string; input: Partial<Submission> };

function fakeApi() {
  const plan = testPlan();
  const claims: Claim[] = [];
  const sent: Sent[] = [];
  const save = (who: AgentIdentity, input: Pick<Submission, "title" | "basedOn" | "changes">, system?: string): Submission => {
    sent.push({ who, input, ...(system ? { system } : {}) });
    return { id: "sub-1", kind: system ? "report" : "change", by: who.name, at: "2026-01-01T00:00:00Z", replaces: {}, lookAt: [], status: "waiting", ...input };
  };
  const api: AgentApi = {
    plan: async () => plan,
    claims: async () => claims,
    claim: async (who, system, action) => {
      const held = claims.find((c) => c.system === system);
      if (held && held.session !== who.session) throw new SuperWireError("claimed_by_other", `"${system}" is claimed by ${held.agent}. Pick another system with whats_left.`);
      if (held) claims.splice(claims.indexOf(held), 1);
      if (action === "release") return null;
      const claim = { system, agent: who.name, session: who.session, until: new Date(Date.now() + 30 * 60_000).toISOString() };
      claims.push(claim);
      return claim;
    },
    propose: async (who, input) => {
      if (input.basedOn.pets === 3) throw new SuperWireError("stale_revision", '"pets" is at revision 4, you read 3. Read it again with open_system.');
      return save(who, input);
    },
    report: async (who, system, input) => save(who, input, system),
    suggestNotes: async (who, items) => {
      for (const { id, ...suggestion } of items) plan.notes.find((n) => n.id === id)!.suggested = { ...suggestion, by: who.name };
    },
  };
  return { api, plan, claims, sent };
}

async function start() {
  const fake = fakeApi();
  const onAgents = vi.fn<(list: { name: string; session: string }[]) => void>();
  const server = await startMcpServer({ api: fake.api, port: 0, token: TOKEN, onAgents });
  cleanUp.push(() => server.dispose());
  return { ...fake, server, onAgents, url: new URL(`http://127.0.0.1:${server.port}/mcp`) };
}

async function connect(url: URL, name = "codex", headers: Record<string, string> = { Authorization: `Bearer ${TOKEN}` }) {
  const client = new Client({ name, version: "1" });
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers } });
  cleanUp.push(() => client.close());
  await client.connect(transport);
  const call = async (tool: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name: tool, arguments: args });
    const [content] = result.content as { type: string; text: string }[];
    return { text: content!.text, failed: result.isError === true };
  };
  return { client, transport, call };
}

/** fetch does not allow a made-up Host, so these requests are written by hand. */
function rawRequest(port: number, headers: Record<string, string>, path = "/mcp"): Promise<{ status: number; body: string; headers: IncomingHttpHeaders }> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } } });
  return new Promise((done, fail) => {
    const req = request({
      host: "127.0.0.1", port, path, method: "POST", agent: false,
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; }).on("end", () => done({ status: res.statusCode ?? 0, body: text, headers: res.headers }));
    });
    req.on("error", fail);
    req.end(body);
  });
}

describe("what agents can reach", () => {
  it("offers exactly the nine tools in the spec, each saying when to call it", async () => {
    const { client } = await connect((await start()).url);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(TOOLS);
    const spec = readFileSync(resolve("docs/SPEC.md"), "utf8");
    const inSpec = /Exactly these: (.+)\./.exec(spec)?.[1]?.match(/\w+/g);
    expect(tools.map((t) => t.name)).toEqual(inSpec);
    for (const tool of tools) {
      expect(tool.description, tool.name).toMatch(/^Call this /);
      expect(tool.inputSchema.type, tool.name).toBe("object");
    }
    expect(client.getInstructions()).toContain("get_overview");
    expect(client.getServerVersion()?.version).toBe(manifest.version);
  });

  it("never reaches humanApi from src/mcp, directly or through another file", () => {
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const code = readFileSync(file, "utf8");
      for (const [, path] of code.matchAll(/(?:from|import|require)\s*\(?\s*["'`](\.[^"'`]+)["'`]/g)) visit(resolve(dirname(file), `${path!.replace(/\.(js|ts)$/, "")}.ts`));
    };
    for (const file of readdirSync(resolve("src/mcp"), { recursive: true, encoding: "utf8" })) if (file.endsWith(".ts")) visit(resolve("src/mcp", file));
    expect(seen.size).toBeGreaterThan(4);
    for (const file of seen) {
      expect(file).not.toMatch(/humanApi/i);
      if (/[\\/]mcp[\\/]/.test(file)) expect(readFileSync(file, "utf8"), file).not.toMatch(/humanApi/i);
    }
  });
});

describe("the tools", () => {
  it("reads the plan", async () => {
    const { call } = await connect((await start()).url);
    expect((await call("get_overview")).text).toContain("- pets: Pets, ship, 0 of 1 rule made");
    expect((await call("open_system", { system: "pets" })).text).toContain('Pass basedOn {"pets": 4}');
    expect((await call("open_system", { system: "gold coins", section: "rules" })).text).toContain("- earn (not made; not marked): Pets earn coins");
    expect((await call("whats_left")).text).toContain("not made: rule merge");
    expect((await call("trace_design", { walkthrough: "loop" })).text).toContain("1. Pets (pets): Merge");
    expect((await call("trace_design", { name: "Mine", steps: [{ system: "coins", what: "Earn" }, { system: "shop", what: "Buy" }] })).text).toContain("Nothing in the plan leads to the next step");
  });

  it("claims, renews and releases under the agent's own name and session", async () => {
    const { url, claims } = await start();
    const { call, transport } = await connect(url, "claude-code");
    expect((await call("claim", { system: "Pets" })).text).toContain("pets is yours for 30 minutes");
    expect(claims).toMatchObject([{ system: "pets", agent: "claude-code", session: transport.sessionId }]);
    expect((await call("open_system", { system: "pets" })).text).toContain("You have claimed it");
    expect((await call("claim", { system: "pets", action: "renew" })).failed).toBe(false);
    expect((await call("claim", { system: "pets", action: "release" })).text).toContain("no longer hold pets");
    expect(claims).toEqual([]);
  });

  it("passes a proposal on unchanged and says it waits for a person", async () => {
    const { url, sent } = await start();
    const { call } = await connect(url);
    const input = { title: "Trade pets", basedOn: { pets: 4 }, changes: [{ type: "add_rule", system: "pets", id: "trade", text: "Pets can be traded" }] };
    expect((await call("propose_change", input)).text).toMatch(/"Trade pets" \(sub-1\) with 1 change\. It waits for a person/);
    expect(sent).toMatchObject([{ who: { name: "codex" }, input }]);
  });

  it("turns a report into changes, dating the test itself", async () => {
    const { url, sent } = await start();
    const { call } = await connect(url);
    const before = Date.now();
    const result = await call("submit_report", {
      system: "pets", title: "Merging works", basedOn: { pets: 4, "pets-coins": 2 }, lookAt: ["the merge screen"],
      made: [
        { rule: "merge", build: "connected", files: ["src/merge.lua"], testPassed: "Merged three cats" },
        { connection: "pets-coins", build: "connected", files: [] },
      ],
      handoff: "Coins are next.",
      lessons: [{ failed: "Lag", why: "Tweens", instead: "Springs", rule: "merge" }, { failed: "Lag", why: "Prints", instead: "None", wholeGame: true }],
    });
    expect(result.failed, result.text).toBe(false);
    expect(sent[0]).toMatchObject({ system: "pets", input: { lookAt: ["the merge screen"], basedOn: { pets: 4, "pets-coins": 2 } } });
    const changes = sent[0]!.input.changes!;
    expect(changes).toMatchObject([
      { type: "report_build", target: { system: "pets", rule: "merge" }, build: "connected", files: ["src/merge.lua"], testPassed: { note: "Merged three cats" } },
      { type: "report_build", target: { wire: "pets-coins" }, build: "connected" },
      { type: "set_handoff", system: "pets", text: "Coins are next." },
      { type: "add_lesson", id: "lag-2", appliesTo: { system: "pets", rule: "merge" } },
      { type: "add_lesson", id: "lag-3", appliesTo: "game" },
    ]);
    const [first, second] = changes;
    if (first?.type !== "report_build" || second?.type !== "report_build") throw new Error("expected two build reports");
    expect(Date.parse(first.testPassed!.at)).toBeGreaterThanOrEqual(before);
    expect(second).not.toHaveProperty("testPassed");
  });

  it("saves note suggestions and moves on to the next notes", async () => {
    const { url, plan } = await start();
    const { call } = await connect(url);
    expect((await call("sort_notes")).text).toContain("- n1 (old.md): Pets glow");
    const { text } = await call("sort_notes", { suggestions: [{ id: "n1", mark: "valid", reason: "Still true" }] });
    expect(plan.notes[0]!.suggested).toEqual({ mark: "valid", reason: "Still true", by: "codex" });
    expect(text).toContain("Saved 1.");
    expect(text).toContain("- n2");
    expect(text).not.toContain("- n1");
  });

  it("explains refusals instead of throwing", async () => {
    const { url, sent } = await start();
    const { call } = await connect(url);
    const cases: [string, Record<string, unknown>, RegExp][] = [
      ["open_system", { system: "gold" }, /Did you mean coins\?/],
      ["open_system", { system: "zzz" }, /Use get_overview/],
      ["propose_change", { title: "x", basedOn: { pets: 3 }, changes: [{ type: "add_idea", system: "pets", text: "Hats" }] }, /revision 4.*Read it again/],
      ["propose_change", { title: "x", basedOn: {}, changes: [{ type: "remove_system", system: "pets" }] }, /changes/],
      ["submit_report", { system: "pets", title: "x", basedOn: {} }, /The report is empty/],
      ["submit_report", { system: "pets", title: "x", basedOn: {}, made: [{ build: "connected", files: [] }] }, /either a rule or a connection/],
      ["submit_report", { system: "pets", title: "x", basedOn: {}, made: [{ connection: "nope", build: "connected", files: [] }] }, /not a connection of pets/],
      ["trace_design", {}, /one of these walkthroughs: loop/],
      ["claim", { system: "pets", action: "approve" }, /action/],
    ];
    for (const [tool, args, message] of cases) {
      const result = await call(tool, args);
      expect(result.failed, `${tool} ${JSON.stringify(args)}`).toBe(true);
      expect(result.text).toMatch(message);
    }
    expect(sent).toEqual([]);
  });

  it("tells agents not to build a rule that contradicts another", async () => {
    const { client } = await connect((await start()).url);
    const { tools } = await client.listTools();
    expect(client.getInstructions()).toContain("DO NOT BUILD");
    expect(tools.find((t) => t.name === "whats_left")!.description).toContain("DO NOT BUILD");
  });

  it("says that a suggested system waits, instead of asking for it again", async () => {
    const { url, plan, sent } = await start();
    const { call } = await connect(url);
    const boat = { type: "add_system" as const, id: "boat", name: "Sail Boat", summary: "Sail", why: "Speed", when: "later" as const };
    const old = saved({ title: "Old boat", status: "rejected", decided: { at: "2026-01-01T00:00:00Z", reason: "Too slow" }, changes: [boat] });
    plan.submissions.push(old, saved({ title: "Add a boat", changes: [boat] }));
    for (const tool of ["open_system", "claim"]) for (const system of ["boat", "sail boat"]) {
      const { text, failed } = await call(tool, { system });
      expect(failed).toBe(true);
      expect(text).toMatch(/not in the plan yet\. claude-code suggested it on 2026-01-02 and it waits for a person\. Do not suggest it again/);
    }
    const again = { title: "A boat", basedOn: {}, changes: [{ ...boat, id: "ship", summary: "Other words" }] };
    expect(await call("propose_change", again)).toMatchObject({ failed: true, text: expect.stringContaining('"Add a boat" by claude-code') });
    expect(sent).toEqual([]);
    plan.submissions = [old];
    expect((await call("open_system", { system: "boat" })).text).toContain("rejected it on 2026-01-01: Too slow");
  });

  it("does not send what is already waiting, unless something about it is new", async () => {
    const { url, plan, sent } = await start();
    const { call } = await connect(url);
    const report = { system: "pets", title: "Progress", basedOn: { pets: 4 }, made: [{ rule: "merge", build: "connected", files: ["src/b.lua", "src/a.lua"], testPassed: "Merged three" }], lessons: [{ failed: "Lag", why: "Tweens", instead: "Springs" }] };
    const proposal = { title: "No ads", basedOn: { game: 1 }, changes: [{ type: "add_game_rule", text: "There are never any ads" }] };
    const keep = (at: string) => plan.submissions.push(saved({ at, title: "Kept", changes: sent.at(-1)!.input.changes! }));

    expect((await call("submit_report", report)).failed).toBe(false);
    keep("2026-01-02T00:00:00Z");
    expect((await call("propose_change", proposal)).failed).toBe(false);
    keep("2026-01-03T00:00:00Z");

    const repeat = { ...report, title: "Again", made: [{ ...report.made[0]!, files: ["src\\a.lua", "src/b.lua"] }] };
    expect(await call("submit_report", repeat)).toMatchObject({ failed: true, text: expect.stringMatching(/already waiting for a person: "Kept" by claude-code/) });
    expect((await call("propose_change", { ...proposal, title: "Ads", changes: [{ type: "add_game_rule", text: "there are never  any ads" }] })).failed).toBe(true);
    expect(sent).toHaveLength(2);

    expect((await call("submit_report", { ...report, made: [{ ...report.made[0]!, testPassed: "Merged three after the fix" }] })).failed).toBe(false);
    keep("2026-01-04T00:00:00Z");
    // Older words are news again once a newer report says something else.
    expect((await call("submit_report", { ...report, lessons: [] })).failed).toBe(false);
  });

  it("gives the reason when a rejected proposal comes back unchanged, but lets work be reported again", async () => {
    const { url, plan, sent } = await start();
    const { call } = await connect(url);
    const no = { status: "rejected" as const, decided: { at: "2026-01-03T00:00:00Z", reason: "Ads pay for servers" } };
    const proposal = { title: "No ads", basedOn: { game: 1 }, changes: [{ type: "add_game_rule" as const, text: "No ads" }] };
    const made = { type: "report_build" as const, target: { system: "pets", rule: "merge" }, build: "connected" as const, files: [] };
    plan.submissions.push(saved({ ...proposal, ...no }), saved({ basedOn: { pets: 4 }, changes: [made], ...no }));

    expect(await call("propose_change", proposal)).toMatchObject({ failed: true, text: expect.stringContaining("rejected this on 2026-01-03: Ads pay for servers.") });
    expect(sent).toEqual([]);
    expect((await call("submit_report", { system: "pets", title: "Fixed", basedOn: { pets: 4 }, made: [{ rule: "merge", build: "connected", files: [] }] })).failed).toBe(false);
    // The plan moved on, so a person may see it differently now.
    plan.game.rev = 2;
    expect((await call("propose_change", { ...proposal, basedOn: { game: 2 } })).failed).toBe(false);
  });

  it("says where to find walkthroughs it does not name", async () => {
    const { url, plan } = await start();
    const { call } = await connect(url);
    plan.walkthroughs = Array.from({ length: 12 }, (_, i) => ({ id: `walk-${i}`, rev: 1, name: `Walk ${i}`, steps: [{ system: "pets", what: "Merge" }] }));
    expect((await call("trace_design")).text).toContain('2 more are listed by get_overview {"section":"walkthroughs"}');
    expect((await call("get_overview", { section: "walkthroughs" })).text).toContain("- walk-11: Walk 11");
  });

  it("does not let an agent call itself a person", async () => {
    const { url, claims } = await start();
    const { call } = await connect(url, "Human");
    await call("claim", { system: "pets" });
    expect(claims[0]!.agent).toBe("agent");
  });
});

describe("who gets in", () => {
  it("refuses a missing or wrong token", async () => {
    const { url, server, onAgents } = await start();
    await expect(connect(url, "codex", {})).rejects.toThrow();
    await expect(connect(url, "codex", { Authorization: "Bearer wrong" })).rejects.toThrow();
    for (const Authorization of ["", "Bearer ", TOKEN, `Bearer ${TOKEN}x`]) {
      expect(await rawRequest(server.port, { Authorization })).toMatchObject({ status: 401, body: expect.stringContaining("connect this agent again") });
    }
    expect(onAgents).not.toHaveBeenCalled();
  });

  it("refuses web pages and foreign hosts even with the right token", async () => {
    const { server } = await start();
    expect((await rawRequest(server.port, {})).status).toBe(200);
    expect((await rawRequest(server.port, { Host: `localhost:${server.port}` })).status).toBe(200);
    for (const Origin of ["https://evil.example", "http://localhost", "null"]) expect((await rawRequest(server.port, { Origin })).status).toBe(403);
    for (const Host of ["evil.example", "127.0.0.1.evil.example", "localhost.evil.example:80", "[::1]"]) expect((await rawRequest(server.port, { Host })).status).toBe(403);
    expect((await rawRequest(server.port, {}, "/approve")).status).toBe(404);
  });

  it("never sends a Content-Length, which some security software corrupts on MCP traffic", async () => {
    const { server } = await start();
    for (const headers of [{}, { Authorization: "" }] as Record<string, string>[]) {
      const reply = await rawRequest(server.port, headers);
      expect(reply.headers).not.toHaveProperty("content-length");
      expect(JSON.parse(reply.body)).toMatchObject({ jsonrpc: "2.0" });
    }
  });

  it("asks for a new connection when a session is unknown", async () => {
    const { server } = await start();
    expect((await rawRequest(server.port, { "Mcp-Session-Id": "made-up" })).status).toBe(404);
  });
});

describe("sessions", () => {
  it("keeps two sessions of the same agent apart and notices when one leaves", async () => {
    const { url, onAgents } = await start();
    const one = await connect(url);
    const two = await connect(url);
    const ids = [one.transport.sessionId, two.transport.sessionId];
    expect(ids[0]).not.toBe(ids[1]);
    await vi.waitFor(() => expect(onAgents.mock.lastCall?.[0]).toEqual(ids.map((session) => ({ name: "codex", session }))));

    await one.call("claim", { system: "pets" });
    const refused = await two.call("claim", { system: "pets" });
    expect(refused).toMatchObject({ failed: true, text: expect.stringContaining("Pick another system") });
    const [a, b] = await Promise.all([one.call("open_system", { system: "pets" }), two.call("open_system", { system: "pets" })]);
    expect(a.text).toContain("You have claimed it");
    expect(b.text).toContain("Claimed by codex");

    await one.transport.terminateSession();
    await vi.waitFor(() => expect(onAgents.mock.lastCall?.[0]).toEqual([{ name: "codex", session: ids[1] }]));
    expect((await two.call("whats_left")).failed).toBe(false);
  });

  it("stops showing an agent that quit without saying goodbye, but lets its session come back", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    cleanUp.push(async () => vi.useRealTimers());
    const { url, server, onAgents } = await start();
    const { client, transport } = await connect(url);
    await vi.waitFor(() => expect(onAgents.mock.lastCall?.[0]).toHaveLength(1));
    const session = transport.sessionId!;
    // The client opens its event stream just after connect returns.
    await new Promise((done) => setTimeout(done, 300));
    vi.advanceTimersByTime(60 * 60_000);
    expect(onAgents.mock.lastCall?.[0]).toHaveLength(1);

    await client.close();
    await vi.waitFor(() => {
      vi.advanceTimersByTime(60_000);
      expect(onAgents.mock.lastCall?.[0]).toEqual([]);
    });
    expect((await rawRequest(server.port, { "Mcp-Session-Id": session })).body).toContain("already initialized");
  });

  it("shuts down cleanly with agents connected and frees the port", async () => {
    const { url, server } = await start();
    await connect(url);
    await connect(url, "claude-code");
    await Promise.all([server.dispose(), server.dispose()]);
    await expect(fetch(url)).rejects.toThrow();
    const again = await startMcpServer({ api: fakeApi().api, port: server.port, token: TOKEN, onAgents: () => undefined });
    expect(again.port).toBe(server.port);
    await again.dispose();
  });

  it("says so when the port is taken instead of moving to another", async () => {
    const other = createServer();
    await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
    cleanUp.push(() => new Promise((done) => other.close(done)));
    const { port } = other.address() as { port: number };
    await expect(startMcpServer({ api: fakeApi().api, port, token: TOKEN, onAgents: () => undefined })).rejects.toThrow(`Port ${port} is already in use`);
  });
});

it("reads the game document over the connection", async () => {
  const { plan, url } = await start();
  const { call } = await connect(url);
  expect((await call("read_document")).text).toContain("has not started");
  plan.sections.push({ id: "the-idea", rev: 1, title: "The idea", order: 1, text: "Calm islands.", edited: { by: "human", at: "2026-01-01T00:00:00Z" } });
  expect((await call("read_document", { section: "the-idea" })).text).toContain("> Calm islands.");
  expect((await call("read_document", { section: "nope" })).failed).toBe(true);
});
