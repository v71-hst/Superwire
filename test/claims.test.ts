import { beforeEach, describe, expect, it } from "vitest";
import { createClaims, type Claims } from "../src/core/claims";
import type { Plan, Store, System } from "../src/shared/types";

const claude = { name: "claude", session: "a" };
const claudeToo = { name: "claude", session: "b" };
const codex = { name: "codex", session: "c" };

const system = (id: string, extra: Partial<System> = {}): System => ({
  id, rev: 1, name: id, when: "ship", status: "active", summary: "", why: "", rules: [], ideas: [], ...extra,
});

const note = { at: "2026-01-02T00:00:00.000Z", reason: "Too slow to play" };
const plan: Plan = {
  game: { rev: 1, name: "Game", pitch: "", rules: [] },
  systems: [system("pets"), system("gold"), system("held", { status: "on_hold", statusNote: note }), system("gone", { status: "removed", statusNote: note })],
  wires: [], lessons: [], problems: [], walkthroughs: [], sections: [], submissions: [], notes: [], layout: {},
};

/** Local files only, with a pause on every read and write so overlapping calls really overlap. */
function memoryStore() {
  const files = new Map<string, string>();
  let writes = 0;
  const pause = () => new Promise((resolve) => setTimeout(resolve, 1));
  const store = {
    load: async () => structuredClone(plan),
    async readLocal<T>(name: string, fallback: T): Promise<T> {
      await pause();
      const text = files.get(name);
      return text === undefined ? fallback : (JSON.parse(text) as T);
    },
    async writeLocal(name: string, value: unknown) {
      await pause();
      writes++;
      files.set(name, JSON.stringify(value));
    },
  } as unknown as Store;
  return { store, writes: () => writes, saved: () => JSON.parse(files.get("claims.json") ?? "[]") as unknown[] };
}

let time: number;
let memory: ReturnType<typeof memoryStore>;
let claims: Claims;
const minutes = (n: number) => { time += n * 60_000; };

beforeEach(() => {
  time = Date.parse("2026-03-01T12:00:00.000Z");
  memory = memoryStore();
  claims = createClaims(memory.store, () => new Date(time));
});

describe("claims", () => {
  it("gives a system to one session for 30 minutes", async () => {
    expect(await claims.take(claude, "pets")).toEqual({ system: "pets", agent: "claude", session: "a", until: "2026-03-01T12:30:00.000Z" });
    await expect(claims.take(codex, "pets")).rejects.toMatchObject({ code: "claimed_by_other", message: expect.stringContaining("30 more min") });
  });

  it("treats two sessions of the same agent as different holders", async () => {
    await claims.take(claude, "pets");
    for (const call of [claims.take, claims.renew, claims.release, claims.require]) {
      await expect(call(claudeToo, "pets")).rejects.toMatchObject({ code: "claimed_by_other", message: expect.stringContaining("another claude session") });
    }
    expect((await claims.require(claude, "pets")).session).toBe("a");
  });

  it("gives an agent its claim back after the window reloaded, and nobody else", async () => {
    await claims.take(claude, "pets");
    await claims.take(claude, "gold");
    // A new window knows none of the old sessions, and agents come back with new ones.
    claims = createClaims(memory.store, () => new Date(time));
    for (const call of [claims.take, claims.renew, claims.release, claims.require]) {
      await expect(call(codex, "pets")).rejects.toMatchObject({ code: "claimed_by_other" });
    }
    expect((await claims.require(claudeToo, "pets")).session).toBe("b");
    expect((await claims.take(claudeToo, "gold")).session).toBe("b");
    const third = { name: "claude", session: "d" };
    await expect(claims.take(third, "pets")).rejects.toMatchObject({ code: "claimed_by_other" });
    await expect(claims.require(third, "gold")).rejects.toMatchObject({ code: "claimed_by_other" });
  });

  it("works on and repairs the file when it holds something else", async () => {
    const good = { system: "gold", agent: "codex", session: "c", until: "2026-03-01T12:10:00.000Z" };
    for (const [damaged, left] of [[{}, []], [[{ system: "pets" }, null, good], [good]]] as const) {
      await memory.store.writeLocal("claims.json", damaged);
      expect(await claims.list()).toEqual(left);
      await claims.take(claude, "pets");
      expect(memory.saved()).toHaveLength(left.length + 1);
    }
  });

  it("lets only one of several simultaneous takers win", async () => {
    const results = await Promise.allSettled([claims.take(claude, "pets"), claims.take(claudeToo, "pets"), claims.take(codex, "pets")]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "rejected"]);
    expect(await claims.list()).toHaveLength(1);
  });

  it("does not lose a claim when two systems are taken at once", async () => {
    await Promise.all([claims.take(claude, "pets"), claims.take(codex, "gold")]);
    expect((await claims.list()).map((c) => c.system).sort()).toEqual(["gold", "pets"]);
  });

  it("extends on renew and when the holder takes it again", async () => {
    await claims.take(claude, "pets");
    minutes(20);
    expect((await claims.renew(claude, "pets")).until).toBe("2026-03-01T12:50:00.000Z");
    minutes(20);
    expect((await claims.take(claude, "pets")).until).toBe("2026-03-01T13:10:00.000Z");
    expect(await claims.list()).toHaveLength(1);
  });

  it("ignores expired claims, and cleans them up with the next claim", async () => {
    await claims.take(claude, "pets");
    minutes(30);
    await expect(claims.require(claude, "pets")).rejects.toMatchObject({ code: "not_claimed" });
    await expect(claims.renew(claude, "pets")).rejects.toMatchObject({ code: "not_claimed" });
    expect(await claims.list()).toEqual([]);
    expect((await claims.take(codex, "gold")).agent).toBe("codex");
    expect(memory.saved()).toHaveLength(1);
  });

  it("never writes when listing, even when a claim has run out", async () => {
    await claims.take(claude, "pets");
    minutes(31);
    const before = memory.writes();
    await claims.list();
    expect(memory.writes()).toBe(before);
  });

  it("frees a system on release, and releasing twice is harmless", async () => {
    await claims.take(claude, "pets");
    await claims.release(claude, "pets");
    await claims.release(claude, "pets");
    expect((await claims.take(codex, "pets")).agent).toBe("codex");
  });

  it("refuses systems that are off limits or unknown, and says why", async () => {
    for (const id of ["held", "gone"]) {
      await expect(claims.take(claude, id)).rejects.toMatchObject({ code: "off_limits", message: expect.stringMatching(/2026-01-02.*Too slow to play/) });
    }
    await expect(claims.take(claude, "nope")).rejects.toMatchObject({ code: "not_found" });
    expect(await claims.list()).toEqual([]);
  });
});
