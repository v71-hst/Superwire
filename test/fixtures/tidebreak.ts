// A made-up pet game used by tests and by test/harness/shot.mjs. Dates are counted back from now,
// so "4 min ago" stays true whenever it is opened. Every call returns fresh objects that are safe to change.
//
// Problem 1 contradicts: Pets says 3 can be equipped, Shop sells a 4th slot.
// Problem 2 look into: nobody says what happens when the bag is full.
// Problem 3 look into: what happens to the pets when a trade is cancelled.

import type { PanelState } from "../../src/shared/protocol";
import type { DocSection, Effect, Id, Plan, Rule, System, Trackable, Wire } from "../../src/shared/types";

const MINUTE = 60_000, DAY = 86_400_000;
const back = (ms: number) => new Date(Date.now() - ms).toISOString();
const minutesAgo = (n: number) => back(n * MINUTE);
const daysAgo = (n: number) => back(n * DAY);

const notMade = (): Trackable => ({ status: "active", build: "not_made", files: [] });
const connected = (file: string, days: number, by = "claude"): Trackable =>
  ({ status: "active", build: "connected", files: [file], reported: { by, at: daysAgo(days) } });
const tested = (file: string, days: number, by = "codex"): Trackable =>
  ({ ...connected(file, days, by), build: "proven", proof: { kind: "test", by, at: daysAgo(days) } });
const checkedInStudio = (file: string, days: number): Trackable =>
  ({ ...connected(file, days + 1), build: "proven", proof: { kind: "studio", by: "human", at: daysAgo(days) } });
const approved = (file: string, days: number): Trackable =>
  ({ ...connected(file, days + 1), build: "proven", proof: { kind: "human", by: "human", at: daysAgo(days) } });
const changedSinceTest = (file: string, days: number): Trackable =>
  ({ ...connected(file, days + 3), stale: { at: daysAgo(days), file } });

const rule = (id: Id, text: string, made: Trackable = notMade(), valid = false): Rule =>
  ({ id, text, ...made, ...(valid ? { valid: { at: daysAgo(6) } } : {}) });

type SystemStart = Pick<System, "id" | "name" | "summary" | "why" | "rules"> & Partial<System>;
const system = (start: SystemStart): System => ({ rev: 1, when: "ship", status: "active", ideas: [], ...start });

const wire = (from: Id, to: Id, effect: Effect, label: string, made: Trackable = notMade(), detail?: string): Wire =>
  ({ id: `${from}-${to}`, rev: 1, from, to, effect, label, ...made, ...(detail ? { detail } : {}) });

function systems(): System[] {
  return [
    system({
      id: "zones", name: "Zones", icon: "map",
      summary: "Islands you unlock one after another, each with better coins and eggs.",
      why: "A new place to reach gives players a goal for the day.",
      rules: [
        rule("start-on-beach", "Everyone starts on Shell Beach", checkedInStudio("src/zones/Start.luau", 12), true),
        rule("five-zones", "There are 5 zones at launch", connected("src/zones/ZoneList.luau", 9), true),
        rule("pay-to-open", "A new zone opens once and stays open", tested("src/zones/Unlock.luau", 8), true),
        rule("better-coins", "Each zone gives 3 times the coins of the last one", tested("src/zones/Unlock.luau", 8)),
        rule("no-skipping", "You can't skip a zone"),
        rule("zone-music", "Each zone has its own music"),
        rule("go-back", "You can go back to any open zone"),
      ],
      ideas: ["A secret zone under the pier"],
    }),
    system({
      id: "quests", name: "Quests", icon: "scroll-text",
      summary: "Three small jobs at a time that pay coins.",
      why: "They tell new players what to try next.",
      rules: [
        rule("three-at-once", "You have 3 quests at a time", tested("src/quests/Quests.luau", 5), true),
        rule("pay-coins", "Finishing a quest pays coins"),
        rule("swap-one", "You can swap one quest a day"),
        rule("first-quest", "The first quest is always to open an egg"),
        rule("no-timer", "Quests never run out"),
      ],
    }),
    system({
      id: "rebirth", name: "Rebirth", icon: "refresh-ccw",
      summary: "Start over from the beach with a coin boost that lasts forever.",
      why: "Players who reach the last zone need a reason to keep going.",
      rules: [
        rule("resets-coins", "Rebirth sets your coins back to zero"),
        rule("keeps-pets", "You keep your pets"),
        rule("boost", "Each rebirth adds 50% more coins, forever"),
      ],
    }),
    system({
      id: "coins", name: "Coins", icon: "coins",
      summary: "The money you pick up by walking over it.",
      why: "Everything you want costs coins, so earning them has to feel good.",
      rules: [
        rule("pick-up", "Walking over coins picks them up", checkedInStudio("src/coins/Pickup.luau", 14), true),
        rule("respawn", "Coins come back after 8 seconds", tested("src/coins/Spawner.luau", 10), true),
        rule("saved", "Coins are saved when you leave", tested("src/data/Save.luau", 11), true),
        rule("no-negative", "Coins can never go below zero", tested("src/coins/Wallet.luau", 11), true),
        rule("short-numbers", "Big numbers are shortened, like 1.2M", approved("src/ui/Numbers.luau", 7)),
        rule("coin-sound", "The pick-up sound rises as you collect more"),
      ],
    }),
    system({
      id: "eggs", name: "Eggs", icon: "egg",
      summary: "Pay coins, watch it wobble, and a pet hatches.",
      why: "Opening an egg is the moment players come back for.",
      rules: [
        rule("cost", "The first egg costs 250 coins", tested("src/eggs/Prices.luau", 4), true),
        rule("always-a-pet", "Every egg gives exactly one pet", tested("src/eggs/Hatch.luau", 4), true),
        rule("show-chances", "The chances are shown before you buy", checkedInStudio("src/ui/EggScreen.luau", 3), true),
        rule("skip-animation", "You can skip the hatching after the first time"),
      ],
      ideas: ["A golden egg once a week"],
    }),
    system({
      id: "shop", name: "Shop", icon: "shopping-bag",
      summary: "Extras players can buy with Robux.",
      why: "It pays for the game without making anyone else's game worse.",
      rules: [
        rule("no-pay-to-win", "Nothing in the shop beats what you can earn", approved("src/shop/Items.luau", 9), true),
        rule("double-coins", "The 2x pass doubles the coins you pick up", connected("src/shop/Passes.luau", 2, "codex")),
        rule("fourth-slot", "The shop sells a 4th pet slot"),
        rule("gift-pass", "You can buy a pass for a friend"),
      ],
    }),
    system({
      id: "pets", name: "Pets", icon: "paw-print", rev: 4,
      summary: "Pets follow you and boost the coins you pick up. They're the reason to open eggs.",
      why: "Players show off their pets, and a better pet is always worth one more egg.",
      rules: [
        rule("follow", "Pets follow the player", checkedInStudio("src/pets/Follow.luau", 15), true),
        rule("equip-3", "You can equip 3 at a time", tested("src/pets/Equip.luau", 12)),
        rule("boosts-add", "Boosts from pets add up", changedSinceTest("src/pets/Boost.luau", 1), true),
        rule("gold", "Three of the same pet make a gold one"),
        rule("bag-50", "The bag holds 50 pets"),
        rule("level-up", "Pets level up", { ...notMade(), status: "on_hold", statusNote: { at: daysAgo(17), reason: "Waiting until trading works." } }),
        rule("fight", "Pets fight each other", { ...notMade(), status: "removed", statusNote: { at: daysAgo(26), reason: "Players ignored it, and it slowed down full servers." } }),
      ],
      ideas: ["A pet that sniffs out secret eggs", "Pets that wear hats"],
      handoff: { by: "codex", at: minutesAgo(4), text: "Gold pets are made and wait for your OK. The bag limit is next, but problem 2 needs an answer first." },
    }),
    system({
      id: "trading", name: "Trading", icon: "arrow-left-right",
      summary: "Two players swap pets when both say yes.",
      why: "Rare pets are worth more when friends want them.",
      rules: [
        rule("both-agree", "Both players must press Accept", notMade(), true),
        rule("wait-5", "Accept waits 5 seconds after any change"),
        rule("same-server", "You can only trade with someone near you"),
        rule("cancel-any-time", "Either player can cancel at any time"),
        rule("history", "You can see your last 20 trades"),
      ],
    }),
    system({
      id: "daily-gifts", name: "Daily gifts", icon: "gift", when: "later", status: "on_hold",
      statusNote: { at: daysAgo(10), reason: "Not needed until enough players come back every day." },
      summary: "A small gift for coming back each day.",
      why: "It gives players a reason to look in.",
      rules: [rule("seven-days", "The gifts get better for 7 days"), rule("miss-a-day", "Missing a day never resets you")],
    }),
    system({
      id: "auto-clicker", name: "Auto clicker", icon: "mouse-pointer-click", status: "removed",
      statusNote: { at: daysAgo(24), reason: "Players earned coins while away, so opening eggs stopped mattering." },
      summary: "Collected coins without walking.", why: "It was meant to help players on phones.",
      rules: [rule("clicks-alone", "Collects coins every second")],
    }),
  ];
}

function tidebreakPlan(): Plan {
  return {
    game: {
      rev: 3, name: "Tidebreak", pitch: "Hatch pets that help you collect coins across a chain of islands.",
      rules: ["Nothing a player earned is ever taken away without asking", "Everything works on a phone with one thumb"],
    },
    systems: systems(),
    wires: [
      wire("zones", "coins", "gives", "give", tested("src/zones/Unlock.luau", 8), "Coins lie around in every zone."),
      wire("quests", "coins", "gives", "give"),
      wire("rebirth", "coins", "resets", "resets"),
      wire("coins", "eggs", "costs", "buy", tested("src/eggs/Prices.luau", 4)),
      wire("eggs", "pets", "turns_into", "hatch into", connected("src/eggs/Hatch.luau", 4), "Every egg gives one pet."),
      wire("pets", "coins", "boosts", "boost", changedSinceTest("src/pets/Boost.luau", 1)),
      wire("shop", "coins", "boosts", "boosts", connected("src/shop/Passes.luau", 2, "codex")),
      wire("shop", "pets", "unlocks", "sells a slot for", notMade(), "A 4th place for a pet that follows you."),
      wire("pets", "trading", "turns_into", "can be swapped in"),
      wire("daily-gifts", "coins", "gives", "give", { ...notMade(), status: "on_hold", statusNote: { at: daysAgo(10), reason: "Waits with Daily gifts." } }),
      wire("auto-clicker", "coins", "gives", "collects", { ...notMade(), status: "removed", statusNote: { at: daysAgo(24), reason: "Removed with the auto clicker." } }),
    ],
    lessons: [
      {
        id: "pets-on-each-screen", rev: 1, appliesTo: { system: "pets", rule: "follow" }, by: "claude", at: daysAgo(15),
        failed: "Moving them on the server made them stutter.", why: "The server only sends positions 20 times a second.",
        instead: "Move them on each player's screen.",
      },
      {
        id: "one-save-per-leave", rev: 1, appliesTo: "game", by: "codex", at: daysAgo(11),
        failed: "Saving after every coin lost data on busy servers.", why: "Roblox limits how often you can save.",
        instead: "Save every 2 minutes and once when the player leaves.",
      },
      {
        id: "round-egg-prices", rev: 1, appliesTo: { system: "eggs" }, by: "claude", at: daysAgo(4),
        failed: "Prices like 263 coins confused testers.", why: "They could not tell how far away the next egg was.",
        instead: "Round every price to 50 coins.",
      },
    ],
    problems: [
      {
        id: "equip-3-or-4", rev: 1, no: 1, kind: "contradicts", title: "3 pets or 4?", source: "check", key: "number:pets/equip-3:shop/fourth-slot", status: "open",
        detail: "Pets says you can equip 3 at a time, but the Shop sells a 4th slot.",
        about: [{ system: "pets", rule: "equip-3" }, { system: "shop", rule: "fourth-slot" }],
        options: [
          { label: "3 pets, and a 4th if you buy it", result: "The rule for Pets mentions the extra slot", changes: [{ type: "edit_rule", system: "pets", rule: "equip-3", text: "You can equip 3 at a time, or 4 with the extra slot" }] },
          { label: "Always 3 pets", result: "The Shop sells a bigger bag instead", changes: [{ type: "edit_rule", system: "shop", rule: "fourth-slot", text: "The shop sells a bigger pet bag" }] },
        ],
      },
      {
        id: "bag-full", rev: 1, no: 2, kind: "look_into", title: "What if the pet bag is full?", source: "check", key: "limit:pets/bag-50", status: "open",
        detail: "The bag holds 50 pets, but every egg gives one. No rule says what happens to number 51.",
        about: [{ system: "pets", rule: "bag-50" }, { system: "eggs", rule: "always-a-pet" }],
        options: [
          { label: "Stop the player before they pay", result: "The egg can't be bought until there is room", changes: [{ type: "add_rule", system: "eggs", id: "needs-room", text: "You can't buy an egg while your bag is full" }] },
          { label: "Let the bag go over", result: "The pet is kept, but no more eggs until there is room", changes: [{ type: "edit_rule", system: "pets", rule: "bag-50", text: "The bag holds 50 pets, and one more from an egg you already paid for" }] },
        ],
      },
      {
        id: "trade-cancelled", rev: 1, no: 3, kind: "look_into", title: "What if a trade is cancelled?", source: "claude", status: "open",
        detail: "Trading doesn't say where the pets go when one player cancels or leaves halfway.",
        about: [{ system: "trading", rule: "cancel-any-time" }], options: [],
      },
      {
        id: "coins-on-rebirth", rev: 2, no: 4, kind: "look_into", title: "Do you keep pets after a rebirth?", source: "human", status: "settled",
        detail: "Rebirth said you start over, but not what you keep.", about: [{ system: "rebirth", rule: "keeps-pets" }], options: [],
        settled: { at: daysAgo(6), answer: "You keep your pets" },
      },
    ],
    sections: [],
    walkthroughs: [
      { id: "buy-an-egg", rev: 1, name: "Buy an egg", steps: [
        { system: "zones", what: "You pick up coins" }, { system: "coins", what: "You pay 250 coins" }, { system: "eggs", what: "The egg hatches" },
        { system: "pets", what: "A pet joins your bag" }, { system: "coins", what: "You earn coins faster" },
      ] },
      { id: "first-trade", rev: 1, name: "Make a first trade", steps: [
        { system: "pets", what: "You pick a pet to offer" }, { system: "trading", what: "You both press Accept" }, { system: "pets", what: "The new pet follows you" },
      ] },
      { id: "first-minutes", rev: 1, name: "The first two minutes", steps: [
        { system: "zones", what: "You land on Shell Beach" }, { system: "quests", what: "A quest asks you to open an egg" }, { system: "coins", what: "You have enough for one" },
      ] },
    ],
    submissions: [
      {
        id: "gold-pets", kind: "report", by: "codex", at: minutesAgo(4), title: "Codex made gold pets", basedOn: { pets: 4 }, replaces: {}, lookAt: ["the merge screen"], status: "waiting",
        changes: [
          { type: "report_build", target: { system: "pets", rule: "gold" }, build: "connected", files: ["src/pets/Merge.luau", "src/ui/MergeScreen.luau"], testPassed: { at: minutesAgo(6), note: "12 merge checks passed" } },
          { type: "add_lesson", id: "merge-on-server", appliesTo: { system: "pets", rule: "gold" }, failed: "Merging on the player's screen let cheaters make gold pets for free.", why: "Players can change anything that runs on their own screen.", instead: "Merge pets on the server." },
          { type: "add_rule", system: "pets", id: "gold-is-final", text: "Gold pets can't merge again" },
        ],
      },
      {
        id: "faster-coins", kind: "change", by: "claude", at: minutesAgo(52), title: "Coins could come back faster", basedOn: { coins: 1, quests: 1 }, lookAt: [], status: "waiting",
        replaces: { "coins/respawn.text": "Coins come back after 8 seconds" },
        changes: [
          { type: "edit_rule", system: "coins", rule: "respawn", text: "Coins come back after 5 seconds" },
          { type: "add_idea", system: "quests", text: "A quest that sends you to a quiet part of the island" },
        ],
      },
      {
        id: "eggs-half-price", kind: "change", by: "codex", at: daysAgo(2), title: "Eggs could cost half", basedOn: { eggs: 1 }, lookAt: [],
        replaces: { "eggs/cost.text": "The first egg costs 250 coins" }, status: "rejected",
        decided: { at: daysAgo(1), reason: "Eggs should stay something you save up for." },
        changes: [{ type: "edit_rule", system: "eggs", rule: "cost", text: "The first egg costs 125 coins" }],
      },
    ],
    notes: [
      { id: "note-1", text: "Pets should glow when they are rare", source: "docs/old-ideas.md", line: 12, suggested: { mark: "valid", reason: "Nothing in the plan speaks against it", about: { system: "pets" }, by: "claude" } },
      { id: "note-2", text: "Players can hold 100 pets", source: "docs/old-ideas.md", line: 18, suggested: { mark: "contradicts", reason: "The plan says the bag holds 50", about: { system: "pets", rule: "bag-50" }, by: "claude" } },
      { id: "note-3", text: "Add a trade screen", source: "TODO.txt", line: 3, suggested: { mark: "done", reason: "Trading is in the plan already", about: { system: "trading" }, by: "claude" } },
      { id: "note-4", text: "Use the auto clicker for phone players", source: "TODO.txt", line: 7, suggested: { mark: "outdated", reason: "You removed the auto clicker on purpose", about: { system: "auto-clicker" }, by: "claude" } },
      { id: "note-5", text: "Do eggs cost more after a rebirth?", source: "notes/meeting.md", line: 4, suggested: { mark: "look_into", reason: "No rule answers this", about: { system: "rebirth" }, by: "claude" } },
      { id: "note-6", text: "The beach needs more palm trees", source: "notes/meeting.md", line: 9 },
      { id: "note-7", text: "Coins should sparkle", source: "notes/meeting.md", line: 11, mark: "valid" },
    ],
    layout: {
      zones: { x: 0, y: 0 }, quests: { x: 0, y: 180 }, rebirth: { x: 0, y: 360 }, coins: { x: 376, y: 140 }, eggs: { x: 376, y: 500 },
      shop: { x: 752, y: 0 }, pets: { x: 752, y: 300 }, trading: { x: 752, y: 600 }, "daily-gifts": { x: 0, y: 600 }, "auto-clicker": { x: 376, y: 660 },
    },
  };
}

/** Busy: 3 problems, 2 submissions, old notes, one agent working and one outside edit. */
export function tidebreak(): PanelState {
  return {
    plan: tidebreakPlan(), folder: "tidebreak",
    claims: [{ system: "pets", agent: "codex", session: "s1", until: new Date(Date.now() + 22 * MINUTE).toISOString() }],
    agents: [{ name: "Codex", connected: true, workingOn: "pets", minutesLeft: 22 }, { name: "Claude", connected: true }],
    outsideEdits: [{ path: "systems/zones.json", at: minutesAgo(31), summary: "Zones was edited by hand: one rule changed" }],
  };
}

/** Tidebreak with its game document. Nobody wrote about Rebirth yet, and Claude just did. */
export function written(): PanelState {
  const state = tidebreak(), plan = state.plan!;
  const section = (id: Id, title: string, text: string, more: Partial<DocSection> = {}): DocSection =>
    ({ id, rev: 1, title, order: 0, text, edited: { by: "human", at: daysAgo(2) }, ...more });
  plan.sections = [
    section("the-idea", "The idea", [
      "Tidebreak is a game about small islands and big collections. You land on Shell Beach with nothing, pick up a few coins, and open your first egg within two minutes.",
      "### How it should feel", "- **Calm**, with something to do in every corner", "- Easy to play with one thumb", "    - Also while you stand in a bus", "- *Never* unfair",
      "### A normal day", "1. Look at your pets", "2. Do three quests", "3. Open the egg you saved for",
    ].join("\n\n").replace(/\n\n(?= {0,4}(?:-|2\.|3\.) )/g, "\n")),
    section("pets-text", "Pets", "Pets are the heart of Tidebreak. They follow you across the islands and boost every coin you pick up, so a better pet always means a faster trip to the next zone.\n\nPlayers should want to show them off. When you meet someone with a gold pet, you should notice it from across the beach.", {
      system: "pets", edited: { by: "human", at: minutesAgo(12) },
      below: "Gold pets are the long goal. Three of the same pet melt together in a short show that everyone nearby can see.",
    }),
    section("eggs-text", "Eggs", "An egg wobbles for three seconds before it opens. That short wait is the best part of the game, so it never gets longer or shorter.", { system: "eggs" }),
    section("coins-text", "Coins", "Coins lie on the sand in small groups, so walking always pays a little.", { system: "coins" }),
    section("trading-text", "Trading", "Trading should feel like meeting a friend at a market. You stand next to each other and put your pets on the table. Both players see the same table. Accept stays grey for a moment after any change.", { system: "trading" }),
    section("shop-text", "Shop", "The shop sells extras, never power.", { system: "shop" }),
    section("zones-text", "Zones", "Every island has its own colour, its own music and one thing you can only find there.", { system: "zones", edited: { by: "claude", at: daysAgo(3) } }),
    section("quests-text", "Quests", "", { system: "quests" }),
  ].map((item, i) => ({ ...item, order: i + 1 }));
  plan.submissions.push({
    id: "about-rebirth", kind: "change", by: "claude", at: minutesAgo(3), title: "Claude wrote about Rebirth", basedOn: { "zones-text": 1 }, lookAt: [], status: "waiting",
    replaces: { "zones-text.text": "Every island has its own colour, its own music and one thing you can only find there." },
    changes: [
      {
        type: "add_section", id: "rebirth-text", title: "Rebirth", system: "rebirth", after: "zones-text",
        text: "When you reach the last island, the sea offers you a deal. Give back your coins, and every coin after that is worth more.\n\n- You wake up on Shell Beach again\n- Your pets are still with you",
      },
      { type: "edit_section", section: "zones-text", text: "Every island has its own colour, its own music and one thing you can only find there. The last one hides the door to Rebirth." },
    ],
  });
  return state;
}

/** The port is taken, so Claude and Codex cannot connect. */
export function cantConnect(): PanelState {
  return { ...tidebreak(), agents: [], claims: [], outsideEdits: [], connectionError: "Close any other VS Code window with this game open, then try again. Your plan is safe, and you can keep using it." };
}

/** Someone broke a plan file by hand, so the panel shows the last good copy. */
export function brokenFile(): PanelState {
  return { ...tidebreak(), outsideEdits: [{ path: "systems/shop.json", at: minutesAgo(9), summary: "Shop can't be read", broken: true }] };
}

/** The same plan with nothing left to do. */
export function calm(): PanelState {
  const state = tidebreak();
  if (state.plan) Object.assign(state.plan, { problems: [], submissions: [], notes: [] });
  return { ...state, claims: [], agents: [{ name: "Claude", connected: true }], outsideEdits: [] };
}

/** A plan that was only just started. */
export function empty(): PanelState {
  return {
    plan: { game: { rev: 1, name: "Tidebreak", pitch: "", rules: [] }, systems: [], wires: [], lessons: [], problems: [], walkthroughs: [], sections: [], submissions: [], notes: [], layout: {} },
    folder: "tidebreak", claims: [], agents: [], outsideEdits: [],
  };
}

/** A folder without a plan. */
export function firstRun(): PanelState {
  return { plan: null, folder: "tidebreak", claims: [], agents: [], outsideEdits: [] };
}

/** 300 systems, some with long names and problems, for speed and layout checks. */
export function large(count = 300): PanelState {
  const names = ["Pets", "Eggs", "Coins", "Quests", "Zones", "Trading", "Rebirth", "Potions", "Clans", "Fishing", "Garden", "Weather"];
  const icons = ["paw-print", "egg", "coins", "scroll-text", "map", "arrow-left-right", "refresh-ccw", "flask-conical", "users", "fish", "sprout", "cloud-rain"];
  const columns = 20;
  const id = (i: number): Id => `system-${i}`;
  const plan = empty().plan!;
  const at = daysAgo(3);
  for (let i = 0; i < count; i++) {
    const status = i % 37 === 5 ? "on_hold" : i % 41 === 7 ? "removed" : "active";
    plan.systems.push(system({
      id: id(i), name: i % 29 === 3 ? `${names[i % 12]} that only appear on rainy evenings ${i}` : `${names[i % 12]} ${i}`, icon: icons[i % 12]!, status,
      ...(status === "active" ? {} : { statusNote: { at, reason: "Not needed for launch." } }),
      summary: "One of many systems.", why: "To see how a big plan behaves.",
      rules: [rule("first", "It works", i % 3 ? tested("src/a.luau", 3) : notMade(), i % 2 === 0), rule("second", "It feels good")],
    }));
    plan.layout[id(i)] = { x: (i % columns) * 376, y: Math.floor(i / columns) * 160 };
    if (i % columns > 0) plan.wires.push(wire(id(i - 1), id(i), "gives", "give"));
    if (i >= columns && i % 3 === 0) plan.wires.push(wire(id(i - columns), id(i), "boosts", "boosts", tested("src/a.luau", 3)));
  }
  for (let no = 1; no <= 40; no++) {
    const first = (no * 7) % count, second = (first + 1) % count;
    plan.problems.push({
      id: `problem-${no}`, rev: 1, no, kind: no % 3 ? "look_into" : "contradicts", title: `Two rules need a decision ${no}`, detail: "The rules do not agree.",
      about: [{ system: id(first), rule: "first" }, { system: id(second), rule: "first" }], options: [], source: "check", key: `large:${no}`, status: "open",
    });
  }
  return { ...empty(), plan, folder: "large" };
}

/** Every named state shot.mjs can open. */
export const fixtures: Readonly<Record<string, () => PanelState>> = {
  tidebreak, written, "cant-connect": cantConnect, "broken-file": brokenFile, calm, empty, "first-run": firstRun, large: () => large(),
};
