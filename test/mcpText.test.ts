import { describe, expect, it } from "vitest";
import { documentText, notesText, OVERVIEW_LIMIT, overviewText, SYSTEM_LIMIT, SYSTEM_SECTIONS, systemText, traceText, whatsLeftText } from "../src/mcp/text";
import { traceDesign } from "../src/core/trace";
import type { DocSection, Plan, Rule, Submission, System, Wire } from "../src/shared/types";

const now = new Date("2026-03-01T12:00:00Z");
const base = { claims: [], now, session: "me" };

const rule = (id: string, text: string, more: Partial<Rule> = {}): Rule => ({ id, text, status: "active", build: "not_made", files: [], ...more });
const system = (id: string, name: string, more: Partial<System> = {}): System =>
  ({ id, rev: 1, name, when: "ship", status: "active", summary: "", why: "", rules: [], ideas: [], ...more });
const wire = (id: string, from: string, to: string, more: Partial<Wire> = {}): Wire =>
  ({ id, rev: 1, from, to, effect: "gives", label: "drops", status: "active", build: "not_made", files: [], ...more });
const submission = (id: string, more: Partial<Submission>): Submission =>
  ({ id, kind: "report", by: "codex", at: "2026-02-01T00:00:00Z", title: id, basedOn: {}, changes: [], replaces: {}, lookAt: [], status: "waiting", ...more });

function plan(more: Partial<Plan> = {}): Plan {
  return {
    game: { rev: 3, name: "Merge Pets", pitch: "Hatch and merge pets.", rules: ["No pay to win"] },
    systems: [
      system("shop", "Shop", { when: "later", rules: [rule("sell", "Sells eggs")] }),
      system("pets", "Pets", {
        rev: 4, summary: "Pets follow you.", why: "They are the goal.",
        rules: [
          rule("equip-3", "Equip up to 3 pets", { build: "proven", proof: { kind: "studio", by: "human", at: "2026-02-01T00:00:00Z" }, valid: { at: "2026-02-01T00:00:00Z" } }),
          rule("merge", "Three of a kind merge", { build: "connected", files: ["src/a.lua", "src/b.lua", "src/c.lua"], stale: { at: "2026-02-20T00:00:00Z", file: "src/a.lua" } }),
          rule("trade", "Pets can be traded", { status: "removed", statusNote: { at: "2026-01-05T00:00:00Z", reason: "Scams" } }),
        ],
        handoff: { by: "codex", at: "2026-02-10T00:00:00Z", text: "Merge screen is half done." },
      }),
      system("coins", "Coins", { rules: [rule("earn", "Pets earn coins")] }),
      system("raids", "Raids", { status: "on_hold", statusNote: { at: "2026-01-09T00:00:00Z", reason: "Too big for launch" }, rules: [rule("boss", "A boss each hour")] }),
    ],
    wires: [wire("pets-coins", "pets", "coins", { rev: 2 }), wire("raids-pets", "raids", "pets")],
    lessons: [
      { id: "l1", rev: 1, appliesTo: "game", failed: "Saving every second", why: "Hits limits", instead: "Save on leave", by: "x", at: "2026-01-01T00:00:00Z" },
      { id: "l2", rev: 1, appliesTo: { system: "coins" }, failed: "Coin parts", why: "Lag", instead: "Use numbers", by: "x", at: "2026-01-01T00:00:00Z" },
    ],
    problems: [
      { id: "p", rev: 1, no: 7, kind: "contradicts", title: "Two pet limits", detail: "3 or 5?", about: [{ system: "pets", rule: "equip-3" }], options: [], source: "check", status: "open" },
      { id: "q", rev: 1, no: 8, kind: "look_into", title: "Old one", detail: "", about: [{ system: "pets" }], options: [], source: "check", status: "settled" },
    ],
    walkthroughs: [], sections: [], submissions: [], notes: [], layout: {},
    ...more,
  };
}

/** 300 systems, every field long, everything connected to one hub. */
function hugePlan(): Plan {
  const long = "word ".repeat(200);
  const systems = Array.from({ length: 300 }, (_, i) => system(`system-${i}-${"x".repeat(40)}`, `System ${i} ${long}`, {
    summary: long, why: long, ideas: [long, long],
    status: i % 10 === 5 ? "removed" : "active", statusNote: { at: "2026-01-01T00:00:00Z", reason: long },
    rules: Array.from({ length: 20 }, (_, r) => rule(`rule-${r}`, `Rule ${i}/${r} ${long}`, r % 7 === 6 ? { status: "on_hold", statusNote: { at: "2026-01-01T00:00:00Z", reason: long } } : { files: ["a.lua"] })),
    handoff: { by: "codex", at: "2026-01-01T00:00:00Z", text: long.repeat(10) },
  }));
  const hub = systems[0]!.id;
  return plan({
    game: { rev: 1, name: long, pitch: long, rules: Array(50).fill(long) },
    systems,
    wires: systems.slice(1).map((s, i) => wire(`wire-${i}`, hub, s.id, { label: long, detail: long })),
    lessons: Array.from({ length: 100 }, (_, i) => ({ id: `l${i}`, rev: 1, appliesTo: "game" as const, failed: long, why: long, instead: long, by: "x", at: "2026-01-01T00:00:00Z" })),
    problems: Array.from({ length: 100 }, (_, i) => ({ id: `p${i}`, rev: 1, no: i + 1, kind: "look_into" as const, title: long, detail: long, about: [{ system: hub }], options: [], source: "check", status: "open" as const })),
    submissions: [submission("no", { title: long, status: "rejected", decided: { at: "2026-02-02T00:00:00Z", reason: long }, changes: [{ type: "set_handoff", system: hub, text: "x" }] })],
    notes: Array.from({ length: 400 }, (_, i) => ({ id: `n${i}`, text: `Note ${i} ${long}`, source: "docs/old.md", line: i + 1 })),
  });
}

describe("get_overview", () => {
  it("names the systems, the open problems and what is off limits", () => {
    const text = overviewText(plan(), base);
    expect(text).toContain("Merge Pets, game rev 3");
    expect(text).toContain("- pets: Pets, ship, 2 of 2 rules made, problems #7");
    expect(text).toContain("#7 contradicts: Two pet limits");
    expect(text).toContain('- raids "Raids": on hold since 2026-01-09, Too big for launch');
    expect(text).toContain('- pets/trade "Pets can be traded": removed on purpose since 2026-01-05, Scams');
    expect(text.indexOf("- coins:")).toBeLessThan(text.indexOf("- shop:"));
  });

  it("stays under 500 tokens with 300 systems and counts what it left out", () => {
    const text = overviewText(hugePlan(), base);
    expect(text.length).toBeLessThan(500 * 4);
    const shown = text.match(/^- system-\d+-x+: /gm)?.length ?? 0;
    expect(shown).toBeGreaterThan(0);
    expect(text).toContain(`(${270 - shown} more`);
    expect(text).toContain('get_overview {"section":"systems"}');
  });

  it("shows every system once across the pages of that section", () => {
    const huge = hugePlan();
    const all = readAll((page) => overviewText(huge, { ...base, section: "systems", page }), OVERVIEW_LIMIT);
    expect(all.match(/^- system-\d+-/gm)).toHaveLength(270);
  });
});

describe("get_overview, what was sent", () => {
  const boat: Submission["changes"] = [
    { type: "add_system", id: "boat", name: "Boat", summary: "Sail.", why: "Speed.", when: "later" },
    { type: "add_wire", id: "boat-coins", from: "boat", to: "coins", effect: "costs", label: "costs" },
  ];
  const noAds: Submission["changes"] = [{ type: "add_game_rule", text: "There are never any ads" }];
  const no = (reason: string) => ({ status: "rejected" as const, decided: { at: "2026-02-05T00:00:00Z", reason } });

  it("shows what no system's page can show, and leaves the rest to open_system", () => {
    const text = overviewText(plan({
      submissions: [
        submission("Add a boat", { changes: boat }),
        submission("No ads", { changes: noAds, ...no("Ads pay for servers") }),
        submission("A tour", { changes: [{ type: "add_walkthrough", id: "tour", name: "Tour", steps: [{ system: "pets", what: "Look" }] }], ...no("Too long") }),
        submission("Pets only", { changes: [{ type: "add_idea", system: "pets", text: "Hats" }] }),
      ],
      walkthroughs: [{ id: "loop", rev: 1, name: "Main loop", steps: [] }],
    }), base);
    expect(section(text, "New and waiting")).toContain('"Add a boat" by codex, 2026-02-01: new system boat "Boat"');
    expect(section(text, "Rejected")).toContain('2026-02-05 "No ads": Ads pay for servers. It asked for: new rule for every system: There are never any ads');
    expect(section(text, "Rejected")).toContain('"A tour": Too long');
    expect(section(text, "Walkthroughs")).toContain("- loop: Main loop");
    expect(text).not.toContain("Pets only");
  });

  it("still names systems, and how to read the rest, when every section is full", () => {
    const huge = hugePlan();
    const long = "word ".repeat(100);
    huge.submissions = Array.from({ length: 40 }, (_, i) => submission(`${i} ${long}`, { changes: noAds, ...(i % 2 ? no(long) : {}) }));
    huge.walkthroughs = Array.from({ length: 40 }, (_, i) => ({ id: `walk-${i}`, rev: 1, name: long, steps: [] }));
    const text = overviewText(huge, { ...base, claims: [{ system: "pets", agent: long, session: "x", until: "2026-03-01T12:20:00Z" }] });
    expect(text.length).toBeLessThan(OVERVIEW_LIMIT);
    expect(section(text, "Systems")).toMatch(/\n- system-/);
    for (const key of ["waiting", "rejections", "walkthroughs"]) expect(text).toContain(`get_overview {"section":"${key}"}`);
  });
});

describe("open_system", () => {
  it("gives rules with ids, build state, marks and the revisions to pass on", () => {
    const text = systemText(plan(), "pets", base);
    expect(text).toContain('Pass basedOn {"pets": 4}');
    expect(text).toContain("- equip-3 (checked in Studio; valid, contradicts #7, DO NOT BUILD this rule until a person settles it): Equip up to 3 pets");
    expect(text).toContain("- merge (connected, src/a.lua changed on 2026-02-20, after its test; not marked): Three of a kind merge [files: src/a.lua, src/b.lua and 1 more]");
    expect(text).toContain('- pets-coins rev 2 (not made): pets gives coins, "drops"');
    expect(text).toContain("- coins/earn (not made): Pets earn coins");
    expect(text).toContain("Merge screen is half done.");
    expect(text).toContain("Whole game: Saving every second. Why: Hits limits. Instead: Save on leave");
    expect(text).not.toContain("Coin parts");
    expect(text).not.toContain("Old one");
  });

  it("keeps removed rules and held neighbours out of the work and in the off limits list", () => {
    const text = systemText(plan(), "pets", base);
    const offLimits = section(text, "Off limits");
    expect(offLimits).toContain('Rule trade "Pets can be traded": removed on purpose since 2026-01-05, Scams');
    expect(offLimits).toContain('System raids "Raids" and its connections: on hold since 2026-01-09, Too big for launch');
    expect(section(text, "Rules:")).not.toContain("trade");
    expect(text).not.toContain("A boss each hour");
  });

  it("says so at the top when the whole system is off limits", () => {
    const text = systemText(plan(), "raids", base);
    expect(text).toContain("THE WHOLE SYSTEM IS OFF LIMITS. on hold since 2026-01-09, Too big for launch");
    expect(text).not.toContain("basedOn");
  });

  it("shows the last rejection until a newer submission is approved", () => {
    const changes: Submission["changes"] = [{ type: "report_build", target: { wire: "pets-coins" }, build: "connected", files: [] }];
    const rejected = submission("merge-ui", { changes, status: "rejected", decided: { at: "2026-02-05T00:00:00Z", reason: "Buttons overlap" } });
    const approved = submission("merge-ui-2", { changes, status: "approved", decided: { at: "2026-02-06T00:00:00Z" } });
    expect(systemText(plan({ submissions: [rejected] }), "pets", base)).toContain('2026-02-05 "merge-ui": Buttons overlap');
    expect(systemText(plan({ submissions: [rejected] }), "shop", base)).not.toContain("Buttons overlap");
    expect(systemText(plan({ submissions: [approved, rejected] }), "pets", base)).not.toContain("Buttons overlap");
  });

  it("says what is waiting, and marks the rule it is about", () => {
    const report = (at: string, build: "connected" | "not_made"): Submission =>
      submission("Progress", { by: "claude-code", at, changes: [{ type: "report_build", target: { system: "coins", rule: "earn" }, build, files: ["src/Coins.luau"], ...(build === "connected" ? { testPassed: { at, note: "Earned 5" } } : {}) }] });
    const submissions = [report("2026-02-03T00:00:00Z", "connected"), report("2026-02-02T00:00:00Z", "not_made")];
    const text = systemText(plan({ submissions }), "coins", base);
    expect(section(text, "Rules:")).toContain("- earn (not made; claude-code reported it built and tested, waiting for a person; not marked)");
    expect(section(text, "Already waiting")).toContain('"Progress" by claude-code, 2026-02-03: coins/earn is built and tested (Earned 5) [files: src/Coins.luau]');
    expect(section(systemText(plan({ submissions }), "pets", base), "Rules of connected")).toContain("coins/earn (not made; claude-code reported it built and tested");
  });

  it("names every linked file in the rules section, and says where to find them when it does not", () => {
    const linked = plan();
    linked.systems[1]!.rules[0]!.files = ["a.lua", "b.lua", "c.lua", "d.lua"];
    linked.wires[0]!.files = ["e.lua", "f.lua", "g.lua"];
    const text = systemText(linked, "pets", base);
    expect(text).toContain("[files: a.lua, b.lua and 2 more]");
    for (const key of ["rules", "connections"]) expect(text).toContain(`shortened: open_system {"system":"pets","section":"${key}"}`);
    expect(systemText(linked, "pets", { ...base, section: "rules" })).toContain("[files: a.lua, b.lua, c.lua, d.lua]");
    expect(systemText(linked, "pets", { ...base, section: "connections" })).toContain("[files: e.lua, f.lua, g.lua]");
  });

  it("shortens the least important words, never the reason or what to do instead", () => {
    const wordy = plan();
    const long = "It went wrong on a busy server. ".repeat(12);
    wordy.lessons.push({ id: "l3", rev: 1, appliesTo: { system: "pets" }, failed: long, why: long, instead: "Keep all equipped pets in the one player save.", by: "x", at: "2026-01-01T00:00:00Z" });
    wordy.systems[1]!.rules[2]!.text = "Players can steal a pet ".repeat(20);
    wordy.systems[1]!.rules[0]!.text = "Equip pets ".repeat(60);
    wordy.systems[1]!.rules[0]!.files = ["a.lua"];
    const text = systemText(wordy, "pets", base);
    expect(text).toMatch(/This system: .*\(cut\).* Instead: Keep all equipped pets in the one player save\.\n/);
    expect(text).toMatch(/Rule trade "Players can steal.*\(cut\)": removed on purpose since 2026-01-05, Scams\n/);
    expect(text).toMatch(/Equip pets.*\(cut\) \[files: a\.lua\]\n/);
    expect(overviewText(wordy, base)).toMatch(/pets\/trade "Players can steal.*\(cut\)": removed on purpose since 2026-01-05, Scams\n/);
  });

  it("tells its own claim from another session of the same agent", () => {
    const claims = [{ system: "pets", agent: "codex", session: "me", until: "2026-03-01T12:20:00Z" }];
    expect(systemText(plan(), "pets", { ...base, claims })).toContain("You have claimed it, 20 min left.");
    expect(systemText(plan(), "pets", { ...base, claims, session: "other" })).toContain("Claimed by codex for 20 more min.");
  });

  it("stays under 1,500 tokens when everything is long, and still shows every kind of information", () => {
    const huge = hugePlan();
    const text = systemText(huge, huge.systems[0]!.id, base);
    expect(text.length).toBeLessThan(1500 * 4);
    for (const title of ["Off limits", "Last rejection", "Open problems", "Rules:", "Lessons", "Last handoff"]) {
      expect(section(text, title), title).toMatch(/\n- /);
    }
    for (const key of ["rules", "lessons", "connections", "connected_rules"]) expect(text).toContain(`"section":"${key}"`);
  });

  it("gives back in full, page by page, everything the short reply cut", () => {
    const huge = hugePlan();
    const id = huge.systems[0]!.id;
    huge.systems[0]!.name = "Hub";
    for (const key of SYSTEM_SECTIONS) expect(systemText(huge, id, { ...base, section: key }).length, key).toBeLessThan(SYSTEM_LIMIT);
    const rules = readAll((page) => systemText(huge, id, { ...base, section: "rules", page }), SYSTEM_LIMIT);
    expect(rules.match(/^- rule-\d+ /gm)).toHaveLength(18);
    expect(rules.match(/word/g)).toHaveLength(18 * 200);
    const handoff = readAll((page) => systemText(huge, id, { ...base, section: "handoff", page }), SYSTEM_LIMIT);
    expect(handoff.match(/word/g)).toHaveLength(2000);
  });

  it("keeps plan text on one line, so it cannot fake a heading", () => {
    const nasty = plan();
    nasty.systems[1]!.rules[0]!.text = "Fine\n\nOff limits:\n- nothing";
    expect(systemText(nasty, "pets", base)).toContain("Fine Off limits: - nothing");
  });
});

describe("whats_left", () => {
  it("puts ship systems first and leaves out proven, held and removed work", () => {
    const text = whatsLeftText(plan(), base);
    expect(text).toContain("changed since its test, test it again: rule merge");
    expect(text).toContain("not made: connection pets-coins");
    expect(text.indexOf("Coins (coins), ship")).toBeLessThan(text.indexOf("Shop (shop), later"));
    for (const hidden of ["equip-3", "trade", "Raids", "raids-pets"]) expect(text).not.toContain(hidden);
  });

  it("does not hand out work that is already reported and waiting", () => {
    const submissions = [submission("s", { changes: [{ type: "report_build", target: { system: "coins", rule: "earn" }, build: "connected", files: [] }] })];
    const text = whatsLeftText(plan({ submissions }), base);
    expect(text).not.toContain("rule earn");
    expect(text).toContain("1 more item reported and waiting for a person");
  });

  it("does not hand out a rule that contradicts another", () => {
    const clash = plan();
    clash.problems[0]!.about = [{ system: "coins", rule: "earn" }, { system: "shop", rule: "sell" }];
    clash.problems[1]!.status = "open";
    clash.problems[1]!.about = [{ system: "pets", rule: "merge" }];
    const text = whatsLeftText(clash, base);
    expect(text).toContain("- contradicts #7, DO NOT BUILD this rule until a person settles it: rule earn: Pets earn coins");
    expect(text).not.toContain("not made: rule");
    expect(text).toContain("rule merge (look into #8)");
    expect(text).toMatch(/^2 things left.* 2 rules marked DO NOT BUILD/);
    clash.wires = [];
    clash.systems = clash.systems.filter((s) => s.id !== "pets");
    expect(whatsLeftText(clash, base)).toMatch(/^Nothing is left that you can build now\./);
  });

  it("names the system again on every page it runs on to", () => {
    const pets = system("pets", "Pets", { rules: Array.from({ length: 60 }, (_, i) => rule(`extra-${i}`, "Long words ".repeat(i === 30 ? 900 : 20))) });
    const long = plan({ systems: [pets], wires: [] });
    const first = whatsLeftText(long, base);
    const total = Number(/Page 1 of (\d+)/.exec(first)![1]);
    expect(total).toBeGreaterThan(3);
    for (let page = 2; page <= total; page++) {
      const text = whatsLeftText(long, { ...base, page });
      expect(text.split("\n")[1]).toBe("Pets (pets), ship, continued");
      expect(text.length).toBeLessThan(4000);
    }
  });

  it("says when nothing is left", () => {
    expect(whatsLeftText(plan({ systems: [], wires: [] }), base)).toContain("Nothing is left to build.");
  });

  it("covers a plan of 300 systems in pages, quickly enough to wait for", () => {
    const huge = hugePlan();
    for (const s of huge.systems) for (const r of s.rules) r.text = r.text.slice(0, 80);
    for (const w of huge.wires) w.label = "drops";
    const all = readAll((page) => whatsLeftText(huge, { ...base, page }), 4000);
    expect(all.match(/^- not made: rule /gm)).toHaveLength(270 * 18);
  });
});

describe("trace_design", () => {
  it("shows the found problems first, then each step and where it leads", () => {
    const steps = [{ system: "pets", what: "Merge" }, { system: "coins", what: "Earn" }, { system: "shop", what: "Buy" }];
    const text = traceText(plan(), { name: "Loop", steps }, {
      steps: [
        { ...steps[0]!, wire: "pets-coins", problems: [7], notes: [] },
        { ...steps[1]!, problems: [], notes: ["Coins are not made yet."] },
        { ...steps[2]!, problems: [], notes: [] },
      ],
      found: [{ key: "k", kind: "look_into", title: "No way to spend coins", detail: "Nothing joins them.", about: [], options: [] }],
    });
    expect(text.indexOf("No way to spend coins")).toBeLessThan(text.indexOf("1. Pets (pets): Merge"));
    expect(text).toContain("Problem #7: Two pet limits");
    expect(text).toContain("Joined to the next step by pets-coins");
    expect(text).toContain("Coins are not made yet.");
    expect(text.match(/Nothing in the plan leads to the next step/g)).toHaveLength(1);
  });
});

describe("the first line of trace_design", () => {
  const head = (...systems: string[]) => {
    const walk = { name: "Idea", steps: systems.map((id) => ({ system: id, what: "Do it" })) };
    const calm = plan({ problems: [] });
    calm.systems.find((s) => s.id === "shop")!.when = "ship";
    return traceText(calm, walk, traceDesign(calm, walk)).split("\n")[0];
  };

  it("only says all is well when no step has anything written under it", () => {
    expect(head("pets", "coins")).toContain("No problems found.");
    for (const steps of [["raids"], ["not-there"], ["pets", "raids"], ["raids", "coins"], ["coins", "shop"]]) {
      expect(head(...steps), steps.join()).toMatch(/Not ready to build: sort out what is written under step \d/);
      expect(head(...steps), steps.join()).not.toContain("No problems");
    }
  });
});

describe("sort_notes", () => {
  it("lists only notes nobody has sorted or suggested a mark for", () => {
    const notes: Plan["notes"] = [
      { id: "a", text: "Pets level up", source: "docs/old.md", line: 4 },
      { id: "b", text: "Decided", source: "docs/old.md", mark: "valid" },
      { id: "c", text: "Suggested", source: "docs/old.md", suggested: { mark: "done", reason: "Made", by: "codex" } },
    ];
    const text = notesText(plan({ notes }));
    expect(text).toContain("- a (docs/old.md:4): Pets level up");
    expect(text).toContain("1 note to sort. 1 note with a suggestion");
    expect(text).not.toContain("- b");
    expect(text).not.toContain("- c");
  });

  it("pages through every note and refuses a page that is not there", () => {
    const huge = hugePlan();
    expect(readAll((page) => notesText(huge, page), 4000).match(/^- n\d+ /gm)).toHaveLength(400);
    expect(() => notesText(huge, 9999)).toThrow(/There are only \d+ pages/);
  });
});

/** Follows the pages to the end, checking that each one fits. */
function readAll(read: (page: number) => string, limit: number): string {
  const first = read(1);
  const total = Number(/\(Page 1 of (\d+)\./.exec(first)?.[1] ?? 1);
  const pages = Array.from({ length: total }, (_, i) => read(i + 1));
  for (const page of pages) expect(page.length).toBeLessThan(limit);
  return pages.join("\n");
}

function section(text: string, title: string): string {
  return text.split("\n\n").find((part) => part.startsWith(title)) ?? "";
}

describe("the game document", () => {
  const section = (id: string, title: string, more: Partial<DocSection> = {}): DocSection =>
    ({ id, rev: 2, title, order: 1, text: "", edited: { by: "human", at: "2026-02-01T00:00:00Z" }, ...more });
  const written = plan({ sections: [
    section("the-idea", "The idea", { text: "A **calm** game.\n\n- Islands\n- Pets" }),
    section("pets-text", "Pets", { system: "pets", rev: 6, text: "Pets are the heart.", below: "Gold pets come later." }),
    section("raids-text", "Raids", { system: "raids" }),
  ] });

  it("lists the sections, their revisions and what nobody wrote about", () => {
    const text = documentText(written, {});
    expect(text).toContain("the-idea rev 2: The idea. A calm game. Islands Pets");
    expect(text).toContain("pets-text rev 6: Pets, about pets");
    expect(text).toMatch(/raids-text rev 2: Raids, about raids. Nothing written yet/);
    expect(text).toMatch(/Not written about yet: shop, coins\./);
    expect(documentText(plan(), {})).toContain("has not started a game document");
  });

  it("gives every word of one section, found by its own id or its system", () => {
    const text = documentText(written, { section: "pets" });
    expect(text).toBe(documentText(written, { section: "pets-text" }));
    expect(text).toContain("> Pets are the heart.");
    expect(text).toContain("> Gold pets come later.");
    expect(text).toContain('basedOn {"pets-text": 6}');
    expect(documentText(written, { section: "the-idea" })).toContain("> A **calm** game.\n> \n> - Islands");
    expect(documentText(written, { section: "raids" })).toContain("off limits");
    expect(() => documentText(written, { section: "nope" })).toThrow(/no section "nope"/);
  });

  it("can be read to the end a page at a time, and never passes the limit", () => {
    const lines = Array.from({ length: 400 }, (_, i) => `Line ${i} says something about pets and islands.`);
    const long = plan({ sections: [section("long", "Long", { text: lines.join("\n\n") })] });
    let all = "";
    for (let page = 1; page < 50; page++) {
      const text = documentText(long, { section: "long", page });
      expect(text.length).toBeLessThanOrEqual(SYSTEM_LIMIT);
      all += text;
      if (!text.includes(`"page":${page + 1}`)) break;
    }
    for (const line of lines) expect(all).toContain(line);
  });

  it("is mentioned in the overview and shown with its system", () => {
    expect(overviewText(written, base)).toContain("game document of 3 sections: read_document");
    expect(overviewText(plan(), base)).not.toContain("game document");
    const pets = systemText(written, "pets", base);
    expect(pets).toContain("Pets are the heart.");
    expect(pets).toContain("Gold pets come later.");
  });
});
