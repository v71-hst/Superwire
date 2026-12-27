// Whole flows with nothing faked but VS Code: a real folder, the real store, a real MCP client and real clicks.

import { appendFile, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { connect as connectSocket, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createStore } from "../src/core/store";
import { createSession, type Session } from "../src/ext/session";
import type { HumanAction, PanelState } from "../src/shared/protocol";
import type { Change, Plan, Rule } from "../src/shared/types";
import { readArchive } from "./archive";

/** Every file that was opened, to show that a game's own files never are. */
const opened = vi.hoisted(() => [] as string[]);
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const noted = <A extends unknown[], R>(open: (path: never, ...rest: A) => R) => (path: unknown, ...rest: A): R => {
    opened.push(String(path));
    return open(path as never, ...rest);
  };
  return { ...real, readFile: noted(real.readFile), open: noted(real.open) };
});

let root: string;
const cleanUp: (() => unknown)[] = [];

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "superwire-session-")); });
afterEach(async () => {
  for (const step of cleanUp.splice(0).reverse()) await step();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const file = (...parts: string[]) => join(root, ...parts);
const planFile = (...parts: string[]) => file(".superwire", ...parts);
const connection = async () => JSON.parse(await readFile(planFile("local", "connection.json"), "utf8")) as { port: number; token: string };

async function write(path: string, text: string): Promise<void> {
  await mkdir(dirname(file(path)), { recursive: true });
  await writeFile(file(path), text);
}

const host = { connectAgent: vi.fn(async () => undefined), openFile: vi.fn(async () => undefined), pickDocument: vi.fn(async (): Promise<string | undefined> => undefined) };
beforeEach(() => vi.clearAllMocks());

/** A VS Code window with this folder open, and everything it told its panel. */
async function openWindow() {
  const session = await createSession(root, host);
  cleanUp.push(() => session.dispose());
  const seen: PanelState[] = [];
  session.onState((state) => seen.push(state));
  return { session, seen };
}

async function openAgent(name = "claude-code") {
  const { port, token } = await connection();
  const client = new Client({ name, version: "1" });
  cleanUp.push(() => client.close().catch(() => undefined));
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return async (tool: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name: tool, arguments: args });
    const [content] = result.content as { text: string }[];
    return { text: content!.text, refused: result.isError === true };
  };
}

const system = (id: string, name: string): Change => ({ type: "add_system", id, name, summary: "", why: "", when: "ship" });
const rule = (systemId: string, id: string, text: string): Change => ({ type: "add_rule", system: systemId, id, text });

/** A small game with a plan. Pets give coins, and coins buy pets. */
async function startGame(session: Session): Promise<void> {
  await session.act({ do: "createPlan", name: "Pet Game", findNotes: false });
  await session.act({ do: "edit", changes: [
    system("pets", "Pets"), system("coins", "Coins"),
    rule("pets", "equip", "Players equip 3 pets"), rule("pets", "follow", "Pets follow the player"), rule("coins", "earn", "Quests give coins"),
    { type: "add_wire", id: "pets-coins", from: "pets", to: "coins", effect: "boosts", label: "boost" },
  ] });
  await write("src/pets.lua", "return {}\n");
}

const planOf = async (session: Session): Promise<Plan> => (await session.state()).plan!;
const getRule = (plan: Plan, id: string): Rule => plan.systems.flatMap((s) => s.rules).find((r) => r.id === id)!;
const revOf = (plan: Plan, id: string): number => plan.systems.find((s) => s.id === id)!.rev;
const waiting = (plan: Plan) => plan.submissions.filter((s) => s.status === "waiting");

/** Claims Pets and reports the equip rule as made and tested. */
async function reportEquip(session: Session, agent: Awaited<ReturnType<typeof openAgent>>): Promise<string> {
  await agent("claim", { system: "pets" });
  const sent = await agent("submit_report", {
    system: "pets", title: "Built equipping", basedOn: { pets: revOf(await planOf(session), "pets") }, handoff: "Merging is next.",
    made: [{ rule: "equip", build: "connected", files: ["src/pets.lua"], testPassed: "Equipped 3 pets, the 4th was refused" }],
  });
  expect(sent).toMatchObject({ refused: false });
  return waiting(await planOf(session)).at(-1)!.id;
}

test("an agent reads, claims, proposes and reports, a person approves, and a changed file drops the proof", async () => {
  const { session } = await openWindow();
  await startGame(session);
  const agent = await openAgent();
  expect((await agent("get_overview")).text).toContain("Pet Game");
  expect((await agent("open_system", { system: "pets" })).text).toContain("Players equip 3 pets");
  expect((await agent("claim", { system: "pets" })).refused).toBe(false);
  expect((await session.state()).agents).toEqual([{ name: "claude-code", connected: true, workingOn: "pets", minutesLeft: 30 }]);

  await agent("propose_change", {
    title: "Pets can swim", basedOn: { pets: revOf(await planOf(session), "pets") }, changes: [rule("pets", "swim", "Pets can swim")],
  });
  await reportEquip(session, agent);
  let plan = await planOf(session);
  expect(waiting(plan).map((s) => s.kind).sort()).toEqual(["change", "report"]);
  // Nothing an agent sends counts yet.
  expect(getRule(plan, "swim")).toBeUndefined();
  expect(getRule(plan, "equip").build).toBe("not_made");

  for (const { id } of waiting(plan)) await session.act({ do: "approve", submission: id });
  plan = await planOf(session);
  expect(plan.submissions).toEqual([]);
  expect(await readArchive(root, "submissions")).toHaveLength(2);
  expect(getRule(plan, "swim").text).toBe("Pets can swim");
  expect(getRule(plan, "equip")).toMatchObject({ build: "proven", proof: { kind: "test", by: "claude-code" }, files: ["src/pets.lua"] });

  await appendFile(file("src", "pets.lua"), "-- changed by hand\n");
  await vi.waitFor(async () => expect(getRule(await planOf(session), "equip")).toMatchObject({ build: "connected", stale: { file: "src/pets.lua" } }), { timeout: 8000, interval: 200 });
  expect((await agent("whats_left")).text).toContain("changed since its test");
  expect(opened.some((path) => path.endsWith("game.json"))).toBe(true);
  expect(opened.filter((path) => path.endsWith("pets.lua"))).toEqual([]);
}, 30_000);

test("a folder cannot stand in for the files a report names", async () => {
  const { session } = await openWindow();
  await startGame(session);
  const agent = await openAgent();
  await agent("claim", { system: "pets" });
  const sent = await agent("submit_report", {
    system: "pets", title: "Built equipping", basedOn: { pets: revOf(await planOf(session), "pets") },
    made: [{ rule: "equip", build: "connected", files: ["src"], testPassed: "It works" }],
  });
  expect(sent).toMatchObject({ refused: true, text: expect.stringContaining("folder") });
  expect((await planOf(session)).submissions).toEqual([]);
}, 20_000);

test("a person's idea and rules for the whole game reach the agents, and a removed one cannot come back", async () => {
  const { session } = await openWindow();
  await session.act({ do: "createPlan", name: "Pet Game", pitch: "Hatch pets and trade them", findNotes: false });
  const agent = await openAgent();
  expect((await agent("get_overview")).text).toContain("Hatch pets and trade them");
  await session.act({ do: "editGame", pitch: "Race pets" });
  await session.act({ do: "edit", changes: [{ type: "add_game_rule", text: "Everything works with one thumb" }, system("pets", "Pets")] });
  await session.act({ do: "editGameRule", text: "Everything works with one thumb", next: "One thumb is enough" });
  expect((await agent("get_overview")).text).toMatch(/Race pets[^]*One thumb is enough/);
  await session.act({ do: "removeGameRule", text: "One thumb is enough", reason: "Tablets need two hands" });
  for (const text of [(await agent("get_overview")).text, (await agent("open_system", { system: "pets" })).text]) expect(text).toMatch(/Off limits[^]*One thumb is enough[^]*Tablets need two hands/);
  const plan = await planOf(session);
  for (const change of [{ type: "add_game_rule", text: "one thumb is enough!" }, rule("pets", "thumb", "One thumb is enough")]) {
    const answer = await agent("propose_change", { title: "Again", basedOn: { game: plan.game.rev, pets: revOf(plan, "pets") }, changes: [change] });
    expect(answer).toMatchObject({ refused: true, text: expect.stringContaining("Tablets need two hands") });
  }
  await session.act({ do: "reopenGameRule", text: "One thumb is enough" });
  expect((await agent("get_overview")).text).not.toContain("Off limits");
}, 20_000);

test("work whose file changed while it waited never shows as tested, not even for a moment", async () => {
  const { session, seen } = await openWindow();
  await startGame(session);
  const id = await reportEquip(session, await openAgent());
  await appendFile(file("src", "pets.lua"), "-- edited while waiting\n");
  await session.act({ do: "approve", submission: id });
  expect(getRule(await planOf(session), "equip").build).toBe("connected");
  expect(seen.filter(({ plan }) => plan && plan.systems.length > 0 && getRule(plan, "equip").build === "proven")).toEqual([]);
}, 20_000);

test("an agent cannot bring back what a person removed, under its own name or another id", async () => {
  const { session } = await openWindow();
  await startGame(session);
  await session.act({ do: "setStatus", item: { kind: "rule", system: "pets", rule: "follow" }, status: "removed", reason: "It made the game slow" });
  await session.act({ do: "setStatus", item: { kind: "system", system: "coins" }, status: "removed", reason: "Gems replace it" });
  const agent = await openAgent("codex");
  const plan = await planOf(session);
  const tries: Change[] = [
    rule("pets", "follow", "Anything"), rule("pets", "trail", "pets FOLLOW the player!"), system("coins", "Something"), system("money", "Coins"),
    { type: "edit_rule", system: "pets", rule: "follow", text: "Pets walk behind the player" }, rule("coins", "spend", "Coins buy pets"),
  ];
  for (const change of tries) {
    const answer = await agent("propose_change", { title: "Bring it back", basedOn: { pets: revOf(plan, "pets"), coins: revOf(plan, "coins") }, changes: [change] });
    expect(answer.refused, JSON.stringify(change)).toBe(true);
    expect(answer.text).toMatch(/slow|Gems replace it/);
  }
  expect((await agent("claim", { system: "coins" })).refused).toBe(true);
  expect((await agent("open_system", { system: "pets" })).text).toMatch(/Off limits[^]*It made the game slow/);
  expect((await planOf(session)).submissions).toEqual([]);
}, 20_000);

test("a rejection reaches the agent, and is put away once newer work is approved", async () => {
  const { session } = await openWindow();
  await startGame(session);
  const agent = await openAgent();
  const first = await reportEquip(session, agent);
  await session.act({ do: "reject", submission: first, reason: "The 4th pet still shows for a second" });
  expect((await agent("open_system", { system: "pets" })).text).toMatch(/Last rejection[^]*The 4th pet still shows/);
  const second = await reportEquip(session, agent);
  await session.act({ do: "approve", submission: second });
  expect((await agent("open_system", { system: "pets" })).text).not.toContain("Last rejection");
  expect((await readArchive(root, "submissions")).map((s) => s.status).sort()).toEqual(["approved", "rejected"]);

  await agent("propose_change", { title: "Add trading", basedOn: {}, changes: [system("trading", "Trading")] });
  await session.act({ do: "reject", submission: waiting(await planOf(session))[0]!.id, reason: "Trading brings scams" });
  expect(await agent("open_system", { system: "trading" })).toMatchObject({ refused: true, text: expect.stringContaining("Trading brings scams") });
}, 20_000);

test("an outside edit is caught, and counts only once a person accepts it", async () => {
  const { session, seen } = await openWindow();
  await startGame(session);
  const agent = await openAgent();
  const pets = planFile("systems", "pets.json");
  await writeFile(pets, (await readFile(pets, "utf8")).replace("equip 3 pets", "equip 30 pets"));
  await vi.waitFor(() => expect(seen.at(-1)!.outsideEdits).toMatchObject([{ path: "systems/pets.json" }]), { timeout: 5000 });
  expect((await agent("open_system", { system: "pets" })).text).toContain("Players equip 3 pets");
  expect((await agent("propose_change", { title: "x", basedOn: { pets: revOf(await planOf(session), "pets") }, changes: [rule("pets", "x", "Pets sleep")] })).refused).toBe(false);

  await session.act({ do: "openPlanFile", path: "systems/pets.json" });
  expect(host.openFile).toHaveBeenCalledExactlyOnceWith(pets);
  for (const path of ["systems/coins.json", "local/connection.json", "../src/pets.lua"]) await expect(session.act({ do: "openPlanFile", path })).rejects.toThrow("nothing left to look at");
  await rm(planFile("systems", "coins.json"));
  await expect(session.act({ do: "openPlanFile", path: "systems/coins.json" })).rejects.toThrow("Undo brings it back");
  await session.act({ do: "revertOutsideEdit", path: "systems/coins.json" });

  await session.act({ do: "acceptOutsideEdit", path: "systems/pets.json" });
  expect((await agent("open_system", { system: "pets" })).text).toContain("Players equip 30 pets");
  expect((await session.state()).outsideEdits).toEqual([]);

  await writeFile(pets, "{ broken");
  await vi.waitFor(() => expect(seen.at(-1)!.outsideEdits).toMatchObject([{ path: "systems/pets.json", broken: true }]), { timeout: 5000 });
  await expect(session.act({ do: "acceptOutsideEdit", path: "systems/pets.json" })).rejects.toThrow("cannot be accepted");
}, 30_000);

test("a Git pull accepted file by file raises no problems of its own, and checks go on after it", async () => {
  const { session, seen } = await openWindow();
  await startGame(session);
  const before = (await planOf(session)).problems;
  // What a teammate's SuperWire wrote. Systems are listed before the wire that joins them.
  const pulled = (id: string) => ({ id, rev: 1, name: id, when: "ship", status: "active", summary: "", why: "", ideas: [],
    rules: [{ id: "one", text: `Players collect ${id}`, status: "active", build: "not_made", files: [] }] });
  const wire = { id: "eggs-zones", rev: 1, from: "eggs", to: "zones", effect: "unlocks", label: "open", status: "active", build: "not_made", files: [] };
  for (const id of ["eggs", "zones"]) await write(`.superwire/systems/${id}.json`, JSON.stringify(pulled(id)));
  await write(".superwire/wires/eggs-zones.json", JSON.stringify(wire));

  const { outsideEdits } = await session.state();
  expect(outsideEdits.map((edit) => edit.path)).toEqual(["systems/eggs.json", "systems/zones.json", "wires/eggs-zones.json"]);
  for (const { path } of outsideEdits) await session.act({ do: "acceptOutsideEdit", path });
  expect((await planOf(session)).problems).toEqual(before);
  expect(seen.every(({ plan }) => (plan?.problems.length ?? 0) <= before.length)).toBe(true);

  // An edit that is undone ends the wait too.
  await write(".superwire/systems/shop.json", JSON.stringify(pulled("shop")));
  await session.act({ do: "edit", changes: [system("trading", "Trading")] });
  expect((await planOf(session)).problems).toEqual(before);
  await session.act({ do: "revertOutsideEdit", path: "systems/shop.json" });
  expect((await planOf(session)).problems).toMatchObject([...before, { title: "How does Trading work?", status: "open" }]);
}, 20_000);

test("a copied game never answers the agents of the original", async () => {
  const first = await openWindow();
  await startGame(first.session);
  await first.session.dispose();
  const original = await connection();
  const copy = `${root}-copy`;
  cleanUp.push(() => rm(copy, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await cp(root, copy, { recursive: true });
  const session = await createSession(copy, host);
  cleanUp.push(() => session.dispose());
  await session.connectAgent("claude");
  const own = host.connectAgent.mock.calls[0] as unknown as [string, string, { port: number; token: string }];
  expect(own[2].token).not.toBe(original.token);
  expect(await answers(own[2].port)).toBe(true);
  expect(await answers(original.port)).toBe(false);
}, 20_000);

test("design checks follow every change, and then everything goes quiet", async () => {
  const { session, seen } = await openWindow();
  await startGame(session);
  await session.act({ do: "edit", changes: [{ type: "add_wire", id: "coins-pets", from: "coins", to: "pets", effect: "needs", label: "needs" }, { type: "add_wire", id: "pets-need", from: "pets", to: "coins", effect: "needs", label: "needs" }] });
  const problem = (await planOf(session)).problems.find((p) => p.key?.startsWith("loop:"));
  expect(problem).toMatchObject({ status: "open", source: "check" });
  await session.act({ do: "setStatus", item: { kind: "wire", wire: "pets-need" }, status: "removed", reason: "Coins come first" });
  expect((await planOf(session)).problems.find((p) => p.id === problem!.id)?.status).toBe("settled");

  const version = () => readFile(planFile("local", "accepted", ".version"), "utf8");
  await new Promise((done) => setTimeout(done, 500));
  const [before, states] = [await version(), seen.length];
  await new Promise((done) => setTimeout(done, 1500));
  expect(await version()).toBe(before);
  expect(seen.length).toBe(states);
}, 20_000);

test("old notes are found once, sorted by an agent, decided by a person and turned into rules and problems", async () => {
  await write("docs/plan.md", "- Pets glow at night\n- Coins rust in the rain\n- Add a boss\n");
  const { session } = await openWindow();
  await session.act({ do: "createPlan", name: "Pet Game", findNotes: true });
  const { notes } = await planOf(session);
  expect(notes.map((n) => n.text)).toEqual(["Pets glow at night", "Coins rust in the rain", "Add a boss"]);
  const agent = await openAgent();
  await agent("sort_notes", { suggestions: [{ id: notes[1]!.id, mark: "contradicts", reason: "Coins are gold." }] });
  expect((await planOf(session)).notes[1]!.mark).toBeUndefined();
  const marks = ["valid", "contradicts", "outdated"] as const;
  for (const [i, note] of notes.entries()) await session.act({ do: "markNote", note: note.id, mark: marks[i]! });
  await session.act({ do: "finishNotes" });
  const plan = await planOf(session);
  expect(plan.notes).toEqual([]);
  expect(plan.game.rules).toEqual(["Pets glow at night"]);
  expect(plan.problems).toMatchObject([{ no: 1, kind: "contradicts", title: "Coins rust in the rain", detail: "This comes from an old note. Coins are gold." }]);
  expect(await readFile(file("docs", "plan.md"), "utf8")).toContain("Add a boss");
}, 20_000);

// ---------- The connection ----------

const listen = (port: number): Promise<Server> => new Promise((done, fail) => {
  const server = createServer().once("error", fail).listen(port, "127.0.0.1", () => done(server));
});
const answers = (port: number): Promise<boolean> => new Promise((done) => {
  const socket = connectSocket(port, "127.0.0.1").once("connect", () => { socket.destroy(); done(true); }).once("error", () => done(false));
});

test("a taken port is explained in the panel, the plan still works, and trying again connects", async () => {
  const before = await openWindow();
  await startGame(before.session);
  await before.session.dispose();
  const { port } = await connection();
  const blocker = await listen(port);
  cleanUp.push(() => blocker.close());

  const { session, seen } = await openWindow();
  await vi.waitFor(() => expect(seen.at(-1)?.connectionError).toContain(`Port ${port} is already in use`), { timeout: 5000 });
  await expect(session.act({ do: "retryConnection" })).rejects.toThrow("try again");
  await session.act({ do: "mark", ref: { system: "pets", rule: "equip" }, mark: "valid" });
  expect(getRule(await planOf(session), "equip").valid).toBeDefined();

  await new Promise((done) => blocker.close(done));
  await session.act({ do: "retryConnection" });
  expect((await session.state()).connectionError).toBeUndefined();
  expect((await connection()).port).toBe(port);
  await openAgent();
}, 20_000);

test("two windows on one game share the plan, only one serves agents, and the other takes over", async () => {
  const first = await openWindow();
  await startGame(first.session);
  const agent = await openAgent();
  await agent("claim", { system: "pets" });

  const second = await openWindow();
  const state = await second.session.state();
  expect(state.agents).toEqual([{ name: "claude-code", connected: true, workingOn: "pets", minutesLeft: 30 }]);
  // Both windows answering the same change must not give a problem two numbers, or write forever.
  await Promise.all([
    first.session.act({ do: "edit", changes: [system("eggs", "Eggs")] }),
    second.session.act({ do: "edit", changes: [system("zones", "Zones")] }),
  ]);
  await vi.waitFor(() => {
    for (const window of [first, second]) expect(window.seen.at(-1)!.plan!.systems.map((s) => s.id)).toEqual(["coins", "eggs", "pets", "zones"]);
    expect(second.seen.at(-1)!.plan).toEqual(first.seen.at(-1)!.plan);
  }, { timeout: 5000 });
  const numbers = (await planOf(first.session)).problems.map((p) => p.no);
  expect(new Set(numbers).size).toBe(numbers.length);

  const id = await reportEquip(second.session, agent);
  await second.session.act({ do: "approve", submission: id });
  expect(getRule(await planOf(second.session), "equip").build).toBe("proven");
  await new Promise((done) => setTimeout(done, 1500));
  expect(second.seen.some((s) => s.connectionError)).toBe(false);

  await first.session.dispose();
  const { port } = await connection();
  await vi.waitFor(async () => expect(await answers(port)).toBe(true), { timeout: 10_000, interval: 250 });
  expect((await (await openAgent())("get_overview")).text).toContain("Pet Game");
  await appendFile(file("src", "pets.lua"), "-- now this window watches\n");
  await vi.waitFor(async () => expect(getRule(await planOf(second.session), "equip").build).toBe("connected"), { timeout: 8000, interval: 200 });
}, 40_000);

test("a folder without a plan offers nothing to agents, and wakes up when Git brings a plan", async () => {
  const { session, seen } = await openWindow();
  expect(await session.state()).toMatchObject({ plan: null, agents: [], outsideEdits: [] });
  await expect(session.connectAgent("claude")).rejects.toThrow("Create a game plan");
  await expect(session.act({ do: "approve", submission: "x" })).rejects.toThrow("no game plan");
  expect(await readdir(root)).toEqual([]);

  const other = createStore(root);
  await other.create("From Git");
  other.dispose();
  await vi.waitFor(() => expect(seen.at(-1)?.plan?.game.name).toBe("From Git"), { timeout: 8000 });
  const { port, token } = await connection();
  await session.connectAgent("claude");
  expect(host.connectAgent).toHaveBeenCalledExactlyOnceWith("claude", root, { port, token });

  // Deleting the plan brings back the first screen, and a new plan gets a connection that works.
  await rm(planFile(), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await vi.waitFor(() => expect(seen.at(-1)?.plan).toBeNull(), { timeout: 8000 });
  await session.act({ do: "createPlan", name: "Again", findNotes: false });
  expect((await (await openAgent())("get_overview")).text).toContain("Again");
}, 30_000);

test("closing the folder stops everything", async () => {
  const { session, seen } = await openWindow();
  await startGame(session);
  const { port } = await connection();
  await openAgent();
  const closed = vi.fn();
  session.onDispose(closed);
  await Promise.all([session.dispose(), session.dispose()]);
  expect(closed).toHaveBeenCalledOnce();
  expect(await answers(port)).toBe(false);
  const count = seen.length;
  await writeFile(planFile("game.json"), "{}");
  await new Promise((done) => setTimeout(done, 2500));
  expect(seen.length).toBe(count);
  await expect(session.act({ do: "finishNotes" } satisfies HumanAction)).rejects.toThrow("closed");
}, 20_000);

test("a document is copied from the file the person picks, and that file is never changed", async () => {
  const { session } = await openWindow();
  await startGame(session);
  const original = "# Pet Game\n\nA calm game.\n\n## Pets\n\nThey *follow* you.\n\n![A pet](pet.png)\n\n## Story\n\nOnce upon a tide.\n";
  await write("docs/GDD.md", original);
  // Changing your mind is not an error, and nothing is started.
  expect(await session.act({ do: "openDocument" })).toBeUndefined();
  expect((await planOf(session)).sections).toEqual([]);

  host.pickDocument.mockResolvedValueOnce(file("docs/GDD.md"));
  expect(await session.act({ do: "openDocument" })).toMatch(/^Copied 3 sections from GDD\.md\. 1 picture was left out/);
  const { sections } = await planOf(session);
  expect(sections.map(({ title, system: about, text }) => [title, about, text])).toEqual([
    ["The idea", undefined, "A calm game."], ["Pets", "pets", "They *follow* you."], ["Story", undefined, "Once upon a tide."],
  ]);
  expect(await readFile(file("docs/GDD.md"), "utf8")).toBe(original);
  await expect(session.act({ do: "openDocument" })).rejects.toThrow(/already has a document/);
  expect(host.pickDocument).toHaveBeenCalledTimes(2);
}, 20_000);

test("only Markdown and text files can become the document, also ones saved by Notepad", async () => {
  const { session } = await openWindow();
  await startGame(session);
  const pick = async (path: string, bytes: Buffer) => {
    await mkdir(dirname(file(path)), { recursive: true });
    await writeFile(file(path), bytes);
    host.pickDocument.mockResolvedValueOnce(file(path));
    return session.act({ do: "openDocument" });
  };
  await expect(pick("gdd.docx", Buffer.from("PK"))).rejects.toThrow(/not a Markdown or text file/);
  await expect(pick("empty.md", Buffer.from(" \n"))).rejects.toThrow(/no writing/);
  await expect(pick("bytes.txt", Buffer.from([0x50, 0xff, 0xc0, 0x80]))).rejects.toThrow(/UTF-8/);
  expect((await planOf(session)).sections).toEqual([]);
  await pick("notepad.txt", Buffer.from("\ufeffPets are * great *", "utf16le"));
  expect((await planOf(session)).sections).toMatchObject([{ text: "Pets are \\* great \\*" }]);
}, 20_000);
