import { SuperWireError, type AgentIdentity, type Claim, type Id, type Store } from "../shared/types";
import { offLimits } from "./changes";
import { claimSchema } from "./schema";

const CLAIM_MS = 30 * 60_000;
const FILE = "claims.json";

/** One agent session per system, for 30 minutes at a time. */
export interface Claims {
  /** Live claims only. Never writes, so a second VS Code window that only looks cannot undo a claim made in the first. */
  list(): Promise<Claim[]>;
  /** Takes a free system, or extends the claim if this session already holds it. An agent also gets back a claim it made before its window reloaded. */
  take(who: AgentIdentity, system: Id): Promise<Claim>;
  /** Extends a live claim held by this session. */
  renew(who: AgentIdentity, system: Id): Promise<Claim>;
  /** Does nothing if nobody holds the system. Refuses to release someone else's claim. */
  release(who: AgentIdentity, system: Id): Promise<void>;
  /** Returns the live claim held by this session, or refuses. */
  require(who: AgentIdentity, system: Id): Promise<Claim>;
}

export function createClaims(store: Store, now: () => Date = () => new Date()): Claims {
  // Reading and writing claims.json is two steps, so calls take turns.
  let queue: Promise<unknown> = Promise.resolve();
  function inTurn<T>(work: () => Promise<T>): Promise<T> {
    const result = queue.then(work);
    queue = result.catch(() => undefined);
    return result;
  }

  /** A damaged entry is left out here, and with that also from the next write. */
  async function live(): Promise<Claim[]> {
    const saved = await store.readLocal<unknown>(FILE, []);
    const claims = (Array.isArray(saved) ? saved : []).flatMap((entry) => claimSchema.safeParse(entry).data ?? []);
    return claims.filter((claim) => Date.parse(claim.until) > now().getTime());
  }

  /**
   * Sessions that made or renewed a claim here. Sessions end with the window that serves them, so a claim by any other
   * one was left behind by a window that closed or reloaded, and its agent has to come back under a new session.
   */
  const sessions = new Set<string>();
  const mayUse = (claim: Claim, who: AgentIdentity) =>
    heldBy(claim, who) || (claim.agent === who.name && !sessions.has(claim.session));

  async function hold(who: AgentIdentity, system: Id, others: Claim[]): Promise<Claim> {
    const until = new Date(now().getTime() + CLAIM_MS).toISOString();
    const claim: Claim = { system, agent: who.name, session: who.session, until };
    sessions.add(who.session);
    await store.writeLocal(FILE, [...others, claim]);
    return claim;
  }

  function refuseOther(claim: Claim, who: AgentIdentity): never {
    const holder = claim.agent === who.name ? `another ${claim.agent} session` : claim.agent;
    const minutes = Math.ceil((Date.parse(claim.until) - now().getTime()) / 60_000);
    throw new SuperWireError(
      "claimed_by_other",
      `"${claim.system}" is claimed by ${holder} for up to ${minutes} more min. Pick another system with whats_left, or try again later.`,
    );
  }

  function requireIn(claims: Claim[], who: AgentIdentity, system: Id): Claim {
    const claim = claims.find((c) => c.system === system);
    if (!claim) {
      throw new SuperWireError("not_claimed", `You do not hold a claim on "${system}", or it ran out after 30 minutes. Claim it first, then try again.`);
    }
    if (!mayUse(claim, who)) refuseOther(claim, who);
    return claim;
  }

  return {
    list: () => inTurn(live),

    take: (who, system) => inTurn(async () => {
      const plan = await store.load();
      if (!plan.systems.some((s) => s.id === system)) {
        throw new SuperWireError("not_found", `There is no system "${system}". Use get_overview to see the system ids.`);
      }
      const off = offLimits(plan, { kind: "system", system });
      if (off) {
        throw new SuperWireError("off_limits", `"${system}" has been off limits since ${off.at.slice(0, 10)} (${off.reason}). Pick another system with whats_left.`);
      }
      const claims = await live();
      const current = claims.find((c) => c.system === system);
      if (current && !mayUse(current, who)) refuseOther(current, who);
      return hold(who, system, claims.filter((c) => c !== current));
    }),

    renew: (who, system) => inTurn(async () => {
      const claims = await live();
      const current = requireIn(claims, who, system);
      return hold(who, system, claims.filter((c) => c !== current));
    }),

    release: (who, system) => inTurn(async () => {
      const claims = await live();
      const current = claims.find((c) => c.system === system);
      if (!current) return;
      if (!mayUse(current, who)) refuseOther(current, who);
      await store.writeLocal(FILE, claims.filter((c) => c !== current));
    }),

    require: (who, system) => inTurn(async () => {
      const claims = await live();
      const claim = requireIn(claims, who, system);
      return heldBy(claim, who) ? claim : hold(who, system, claims.filter((c) => c !== claim));
    }),
  };
}

/** Name and session together: two sessions of the same agent are different holders. */
export function heldBy(claim: Claim, who: AgentIdentity): boolean {
  return claim.agent === who.name && claim.session === who.session;
}
