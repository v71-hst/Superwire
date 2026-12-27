import { build } from "esbuild";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { validateChanges } from "../src/core/changes";
import type { PanelContext } from "../src/shared/protocol";
import type { Plan, Rule } from "../src/shared/types";
import { icons } from "../src/webview/icons";
import { placeSystems } from "../src/core/layout";
import { buildScene } from "../src/webview/main";
import { fitTo, toScreen } from "../src/webview/map/camera";
import { boundsOf, cardRect } from "../src/webview/map/geometry";
import { ago, buildText, listOf, markOf, marksOn, needsYou, newWireId, nextStop, routeExists, shortDate, systemRoute, waitingReport, who } from "../src/webview/text";
import type * as Kit from "../src/webview/ui";
import { fixtures, large, tidebreak } from "./fixtures/tidebreak";
import { openPanel } from "./harness/panel.mjs";

const plan = (): Plan => tidebreak().plan!;
const rule = (p: Plan, system: string, id: string): Rule => p.systems.find((s) => s.id === system)!.rules.find((r) => r.id === id)!;

describe("wording", () => {
  const now = new Date(2026, 11, 16, 12, 0);

  it("counts time the way people say it", () => {
    const at = (...parts: [number, number, number, number, number]) => ago(new Date(...parts).toISOString(), now);
    expect(at(2026, 11, 16, 12, 0)).toBe("just now");
    expect(at(2026, 11, 16, 11, 56)).toBe("4 min ago");
    expect(at(2026, 11, 16, 11, 0)).toBe("1 hour ago");
    expect(at(2026, 11, 15, 23, 0)).toBe("yesterday");
    expect(at(2026, 11, 12, 9, 0)).toBe("12 Dec");
    expect(shortDate(new Date(2025, 0, 3).toISOString(), now)).toBe("3 Jan 2025");
  });

  it("names every build state", () => {
    const p = plan();
    const label = (system: string, id: string) => buildText(rule(p, system, id)).label;
    expect(label("pets", "gold")).toBe("Not made");
    expect(label("zones", "five-zones")).toBe("Connected");
    expect(label("pets", "equip-3")).toBe("Tested");
    expect(label("pets", "follow")).toBe("Checked in Studio");
    expect(label("coins", "short-numbers")).toBe("Approved by you");
    expect(label("pets", "boosts-add")).toBe("Connected, changed since its test");
  });

  it("calls agents by the name people know", () => {
    expect(["claude-code", "Codex CLI", "human", "check", "gemini"].map(who)).toEqual(["Claude", "Codex", "you", "SuperWire", "Gemini"]);
  });

  it("joins lists", () => expect([listOf([]), listOf([1]), listOf([1, 2, 3])]).toEqual(["", "1", "1, 2 and 3"]));
});

describe("reading the plan", () => {
  it("lets an open problem win over Valid, and goes back to Valid once it is settled", () => {
    const p = plan();
    const ref = { system: "eggs", rule: "always-a-pet" };
    expect(markOf(p, ref)).toMatchObject({ kind: "look_into", problem: { no: 2 } });
    p.problems.find((x) => x.no === 2)!.status = "settled";
    expect(markOf(p, ref).kind).toBe("valid");
  });

  it("does not let on-hold or removed rules mark a system", () => {
    const p = plan();
    const pets = p.systems.find((s) => s.id === "pets")!;
    for (const r of pets.rules) if (r.status === "active") r.valid = { at: new Date().toISOString() };
    p.problems = [];
    expect([...marksOn(p, pets)]).toEqual(["valid"]);
  });

  it("moves on to the next thing, and to the map when nothing is left", () => {
    const p = plan();
    expect(nextStop(p, { at: "problem", problem: "equip-3-or-4" })).toEqual({ at: "problem", problem: "bag-full" });
    expect(nextStop(p, { at: "problem", problem: "trade-cancelled" })).toEqual({ at: "problem", problem: "equip-3-or-4" });
    expect(nextStop(p, { at: "submission", submission: "faster-coins" })).toEqual({ at: "submission", submission: "gold-pets" });
    p.submissions = p.submissions.filter((s) => s.id === "gold-pets");
    p.problems = [];
    expect(nextStop(p, { at: "submission", submission: "gold-pets" })).toEqual({ at: "map" });
  });

  it("only keeps routes to things that are still there", () => {
    const p = plan();
    expect(routeExists(p, { at: "problem", problem: "coins-on-rebirth" })).toBe(false);
    expect(routeExists(p, { at: "removed", item: { kind: "rule", system: "pets", rule: "fight" } })).toBe(true);
    expect(routeExists(p, { at: "removed", item: { kind: "rule", system: "pets", rule: "follow" } })).toBe(false);
    expect(systemRoute(p, "auto-clicker")).toEqual({ at: "removed", item: { kind: "system", system: "auto-clicker" } });
  });

  it("finds the report that waits for a rule", () => {
    expect(waitingReport(plan(), { kind: "rule", system: "pets", rule: "gold" })?.id).toBe("gold-pets");
    expect(waitingReport(plan(), { kind: "rule", system: "pets", rule: "follow" })).toBeUndefined();
  });

  it("gives a new wire an id that no system or wire has", () => {
    const p = plan();
    const pets = p.systems.find((s) => s.id === "pets")!;
    p.systems.push({ ...pets, id: "zones-shop", name: "Zone shop" });
    const id = newWireId(p, "zones", "shop");
    expect(id).toBe("zones-shop-2");
    expect(() => validateChanges(p, [{ type: "add_wire", id, from: "zones", to: "shop", effect: "gives", label: "give" }], "human")).not.toThrow();
    expect(newWireId(p, "zones", "coins")).toBe("zones-coins-2");
  });

  it("counts what needs the person", () => {
    expect(needsYou(tidebreak())).toBe(7);
    expect(needsYou(fixtures["cant-connect"]!())).toBe(7);
    expect(needsYou(fixtures["calm"]!())).toBe(0);
    expect(needsYou(fixtures["first-run"]!())).toBe(0);
  });
});

describe("what the map draws", () => {
  const node = (scene: ReturnType<typeof buildScene>, id: string) => scene.nodes.find((n) => n.id === id)!;
  const link = (scene: ReturnType<typeof buildScene>, id: string) => scene.links.find((l) => l.id === id);

  it("puts a problem between two connected systems on their link, and any other on its system", () => {
    const scene = buildScene(plan(), { at: "map" }, null);
    expect(link(scene, "shop-pets")).toMatchObject({ no: 1, tone: "contradicts" });
    expect(link(scene, "eggs-pets")).toMatchObject({ no: 2, tone: "look_into" });
    expect(node(scene, "trading").badge).toEqual({ no: 3, kind: "look_into" });
    expect(node(scene, "pets").badge).toBeUndefined();
    expect(link(scene, "auto-clicker-coins")).toBeUndefined();
  });

  it.each(["on_hold", "removed"] as const)("moves a problem's number to the cards when one of its systems is %s, because that link shows none", (status) => {
    const p = plan();
    p.systems.find((s) => s.id === "shop")!.status = status;
    const scene = buildScene(p, { at: "map" }, null);
    expect(link(scene, "shop-pets")).not.toHaveProperty("no");
    expect(node(scene, "shop").badge).toEqual({ no: 1, kind: "contradicts" });
    expect(node(scene, "pets").badge).toEqual({ no: 1, kind: "contradicts" });
  });

  it("shows every problem of the big plan somewhere", () => {
    const p = large().plan!;
    const scene = buildScene(p, { at: "map" }, null);
    const shown = new Set([...scene.links.map((l) => l.no), ...scene.nodes.map((n) => n.badge?.no)]);
    expect(p.problems.map((x) => x.no).filter((no) => !shown.has(no))).toEqual([]);
  });

  it("puts the number that matters most on a card: the open problem, the filter's kind, then a contradiction", () => {
    const p = plan();
    p.problems.push({ ...p.problems.find((x) => x.no === 3)!, id: "trade-clash", no: 5, kind: "contradicts" });
    const badge = (...where: [Parameters<typeof buildScene>[1], Parameters<typeof buildScene>[2]]) => node(buildScene(p, ...where), "trading").badge?.no;
    expect(badge({ at: "map" }, null)).toBe(5);
    expect(badge({ at: "map" }, "contradicts")).toBe(5);
    expect(badge({ at: "map" }, "look_into")).toBe(3);
    expect(badge({ at: "problem", problem: "trade-cancelled" }, null)).toBe(3);
    expect(badge({ at: "problem", problem: "trade-clash" }, "look_into")).toBe(5);
  });

  it("brightens the systems of an open problem and dims the rest", () => {
    const scene = buildScene(plan(), { at: "problem", problem: "bag-full" }, null);
    expect(scene.nodes.filter((n) => n.look === "active").map((n) => n.id).sort()).toEqual(["eggs", "pets"]);
    expect(link(scene, "shop-pets")).toEqual(expect.objectContaining({ tone: "dim" }));
    expect(link(scene, "shop-pets")).not.toHaveProperty("no");
  });

  it("still crosses out a removed system when a filter or a problem dims it", () => {
    for (const scene of [buildScene(plan(), { at: "map" }, null), buildScene(plan(), { at: "map" }, "contradicts"), buildScene(plan(), { at: "problem", problem: "equip-3-or-4" }, null)]) {
      expect(scene.nodes.filter((n) => n.removed).map((n) => n.id)).toEqual(["auto-clicker"]);
    }
  });

  it("filters by mark, on the map only", () => {
    const bright = (scene: ReturnType<typeof buildScene>) => scene.nodes.filter((n) => n.look !== "dim").map((n) => n.id).sort();
    expect(bright(buildScene(plan(), { at: "map" }, "contradicts"))).toEqual(["pets", "shop"]);
    expect(bright(buildScene(plan(), { at: "map" }, "look_into"))).toEqual(["eggs", "pets", "trading"]);
    expect(bright(buildScene(plan(), { at: "removed", item: { kind: "system", system: "auto-clicker" } }, "contradicts"))).toHaveLength(10);
  });

  it("gives every system its own spot, and keeps the ones a person chose", () => {
    const p = large().plan!;
    p.layout = { "system-9": { x: 40, y: 40 } };
    const places = placeSystems(p);
    expect(places.size).toBe(300);
    expect(places.get("system-9")).toEqual({ x: 40, y: 40 });
    const spots = [...places.values()];
    const clash = spots.some((a, i) => spots.slice(i + 1).some((b) => Math.abs(a.x - b.x) < 240 && Math.abs(a.y - b.y) < 64));
    expect(clash).toBe(false);
  });

  it("places a system named after something every object has", () => {
    const p = plan();
    p.layout = {};
    p.systems = ["constructor", "belts"].map((id) => ({ ...p.systems[0]!, id }));
    p.wires = [];
    expect([...placeSystems(p)]).toEqual([["constructor", { x: 0, y: 0 }], ["belts", { x: 0, y: 136 }]]);
  });

  it("leaves every other card alone when a wire or a system is added, or a card is moved", () => {
    const p = plan();
    p.layout = {};
    const before = placeSystems(p);
    p.wires.push({ ...p.wires[0]!, id: "zones-auto-clicker", to: "auto-clicker" });
    expect(placeSystems(p, before)).toEqual(before);
    p.systems.unshift({ ...p.systems[0]!, id: "boats", name: "Boats" });
    p.layout["zones"] = { x: 346, y: 0 };
    const after = placeSystems(p, before);
    expect(after.get("zones")).toEqual({ x: 346, y: 0 });
    for (const [id, place] of before) if (id !== "zones") expect(after.get(id)).toEqual(place);
    const boats = after.get("boats")!;
    expect([...after].filter(([id, at]) => id !== "boats" && Math.abs(at.x - boats.x) < 240 && Math.abs(at.y - boats.y) < 64)).toEqual([]);
  });
});

it("has clean fixtures: every id they mention exists", () => {
  for (const make of Object.values(fixtures)) {
    const p = make().plan;
    if (!p) continue;
    const systems = new Set(p.systems.map((s) => s.id));
    const mentioned = [
      ...p.wires.flatMap((w) => [w.from, w.to]), ...p.walkthroughs.flatMap((w) => w.steps.map((s) => s.system)),
      ...p.problems.flatMap((x) => x.about.map((a) => a.system)), ...Object.keys(p.layout),
    ];
    expect(mentioned.filter((id) => !systems.has(id))).toEqual([]);
    for (const { about } of p.problems) for (const a of about) if (a.rule) expect(rule(p, a.system, a.rule)).toBeDefined();
    for (const s of p.systems) expect(icons).toHaveProperty(s.icon!);
  }
});

declare global {
  interface Window { kit: typeof Kit; result?: unknown }
}

describe("the kit in a browser", () => {
  let browser: Browser, page: Page, bundled: string;
  beforeAll(async () => {
    const bundle = await build({ stdin: { contents: 'import * as kit from "./src/webview/ui"; window.kit = kit;', resolveDir: process.cwd() }, bundle: true, write: false, format: "iife" });
    browser = await chromium.launch({ channel: "msedge", headless: true });
    page = await browser.newPage();
    bundled = bundle.outputFiles[0]!.text;
    await page.addInitScript(bundled);
  }, 60_000);
  afterAll(() => browser?.close());
  const fresh = () => page.goto("data:text/html,<body></body>");

  it("tells marks apart without colour, and says them out loud", async () => {
    await fresh();
    const marks = await page.evaluate(() => {
      const { mark } = window.kit;
      return [mark("contradicts", 4), mark("contradicts"), mark("look_into"), mark("valid"), mark("none")].map((m) => [m.textContent, m.getAttribute("aria-label")]);
    });
    expect(marks).toEqual([["4", "Contradicts, problem 4"], ["!", "Contradicts"], ["?", "Look into"], ["", "Valid"], ["", "Not marked"]]);
  });

  it("shows plan text as text, never as HTML", async () => {
    await fresh();
    const found = await page.evaluate(() => {
      const { el, row, panel, quote } = window.kit, nasty = "<img src=x onerror=alert(1)>";
      document.body.append(el("p", null, nasty), row({ title: nasty, detail: nasty }), panel({ title: nasty }), quote(nasty, nasty));
      return { images: document.images.length, text: document.querySelector("p")!.textContent };
    });
    expect(found).toEqual({ images: 0, text: "<img src=x onerror=alert(1)>" });
  });

  it("keeps focus, typed text and the cursor when a screen draws again", async () => {
    await fresh();
    await page.evaluate(() => {
      const listeners: (() => void)[] = [];
      const ctx = { onChange: (l: () => void) => { listeners.push(l); return () => {}; } } as unknown as PanelContext;
      const { liveView, panel, field, button } = window.kit;
      document.body.append(liveView(ctx, () => panel({ title: "T" }, button("Other", null), field({ label: "Rule", multiline: true }).element)).element);
      window.result = () => listeners.forEach((l) => l());
    });
    await page.getByLabel("Rule").fill("Pets can swim");
    await page.keyboard.press("ArrowLeft");
    await page.evaluate(() => (window.result as () => void)());
    await page.keyboard.type("m");
    expect(await page.getByLabel("Rule").inputValue()).toBe("Pets can swimm");
  });

  it("will not take an empty reason, and keeps the text when the action is refused", async () => {
    await fresh();
    await page.evaluate(() => {
      let tries = 0;
      const sent: string[] = [];
      window.result = sent;
      void window.kit.reasonDialog({ title: "Remove?", confirm: "Remove it", run: async (reason) => { sent.push(reason); if (tries++ === 0) throw new Error("Someone else is saving. Try again."); } })
        .then((done) => sent.push(`done ${done}`));
    });
    const confirm = page.getByRole("button", { name: "Remove it" });
    await confirm.click();
    expect(await page.getByRole("alert").first().textContent()).toContain("Write a short reason first");
    await page.getByLabel("Why?").fill("Too slow");
    await confirm.click();
    await page.getByText("Someone else is saving").waitFor();
    expect(await page.getByLabel("Why?").inputValue()).toBe("Too slow");
    await confirm.click();
    await expect.poll(() => page.evaluate(() => window.result)).toEqual(["Too slow", "Too slow", "done true"]);
    expect(await page.locator("dialog").count()).toBe(0);
  });

  it("runs a slow button once and shows why it failed", async () => {
    await fresh();
    await page.evaluate(() => {
      window.result = 0;
      document.body.append(window.kit.button("Approve", () => {
        window.result = (window.result as number) + 1;
        return new Promise((_, reject) => setTimeout(() => reject(new Error("The plan changed.")), 100));
      }));
    });
    await page.getByRole("button", { name: "Approve" }).dblclick();
    await page.getByRole("alert").getByText("The plan changed.").waitFor();
    expect(await page.evaluate(() => window.result)).toBe(1);
  });

  it("keeps a message open while the keyboard or the pointer is on it", async () => {
    const own = await browser.newPage();
    try {
      await own.addInitScript(bundled);
      await own.clock.install();
      await own.goto("data:text/html,<body></body>");
      await own.evaluate(() => window.kit.toast("Pets removed", { action: { label: "Put it back", onClick() {} } }));
      const undo = own.getByRole("button", { name: "Put it back" });
      await undo.focus();
      await own.clock.runFor(20_000);
      expect(await undo.evaluate((n) => n === document.activeElement)).toBe(true);
      await undo.hover();
      await undo.blur();
      await own.clock.runFor(20_000);
      expect(await undo.count()).toBe(1);
      await undo.focus();
      await own.mouse.move(0, 0);
      await own.clock.runFor(20_000);
      expect(await undo.count()).toBe(1);
      await undo.blur();
      await own.clock.runFor(6_000);
      expect(await undo.count()).toBe(0);
    } finally {
      await own.close();
    }
  });

  it("moves through a menu with the arrow keys and closes it with Escape", async () => {
    await fresh();
    await page.evaluate(() => {
      const { button, menu } = window.kit;
      const open = button("More", () => menu(open, [{ label: "First", onPick() {} }, "line", { label: "Second", onPick() { window.result = "second"; } }]));
      document.body.append(open);
    });
    const more = page.getByRole("button", { name: "More" });
    await more.click();
    await page.keyboard.press("Escape");
    expect(await page.getByRole("menu").count()).toBe(0);
    await more.click();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    expect(await page.evaluate(() => window.result)).toBe("second");
  });
});

describe("moving around the panel", () => {
  let panel: Awaited<ReturnType<typeof openPanel>>;
  beforeAll(async () => { panel = await openPanel({ route: { at: "system", system: "pets" } }); }, 60_000);
  afterAll(() => panel?.close());
  const title = () => panel.page.locator("h1").textContent();

  it("reopens where the person was, finds with / and goes back with Escape", async () => {
    expect(await title()).toContain("Pets");
    await panel.page.keyboard.press("/");
    expect(await panel.page.evaluate(() => document.activeElement?.hasAttribute("data-search"))).toBe(true);
    await panel.page.keyboard.press("Escape");
    expect(await title()).not.toContain("Pets");
    expect(panel.errors).toEqual([]);
  });

  it("leaves a page whose item is gone from the plan", async () => {
    const other = await openPanel({ route: { at: "problem", problem: "bag-full" } });
    try {
      expect(await other.page.locator("h1").textContent()).toContain("bag");
      await other.page.evaluate(() => window.changeState((s) => { s.plan!.problems = []; }));
      await other.page.locator("[data-search]").waitFor({ timeout: 3000 });
      expect(other.errors).toEqual([]);
    } finally {
      await other.close();
    }
  }, 60_000);
});

describe("the map in the panel", () => {
  /** Where the middle of a card is on screen while the whole map is fitted. */
  const middle = (id: string): [number, number] => {
    const { layout } = plan();
    const camera = fitTo(boundsOf(Object.values(layout).map(cardRect))!, { width: 1280, height: 800, inset: 392 });
    const at = toScreen(camera, { x: layout[id]!.x + 120, y: layout[id]!.y + 32 });
    return [at.x, at.y];
  };
  type Panel = Awaited<ReturnType<typeof openPanel>>;
  const withPanel = async (options: Parameters<typeof openPanel>[0], run: (panel: Panel) => Promise<void>) => {
    const panel = await openPanel({ reducedMotion: true, ...options });
    try {
      await run(panel);
      expect(panel.errors).toEqual([]);
    } finally {
      await panel.close();
    }
  };
  /** Clicking a card opens its page, which shows where the card really is. */
  const titleAfterClick = async ({ page, settle }: Panel, at: [number, number]) => {
    await page.mouse.click(...at);
    await settle();
    return page.locator("h1").textContent();
  };
  const dragEggs = async ({ page, settle }: Panel): Promise<[number, number]> => {
    const [x, y] = middle("eggs"), to: [number, number] = [x + 130, y - 40];
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(...to, { steps: 5 });
    await page.mouse.up();
    await settle();
    return to;
  };

  it("puts a card back at once when its move could not be saved", () => withPanel({ fail: ["move"] }, async (panel) => {
    const to = await dragEggs(panel);
    await panel.page.getByRole("alert").getByText("nothing was saved").waitFor();
    expect(await titleAfterClick(panel, to)).not.toBe("Eggs");
    expect(await titleAfterClick(panel, middle("eggs"))).toBe("Eggs");
  }), 60_000);

  it("leaves a card where it was dropped once that is saved", () => withPanel({}, async (panel) => {
    const to = await dragEggs(panel);
    expect(await titleAfterClick(panel, middle("eggs"))).not.toBe("Eggs");
    expect(await titleAfterClick(panel, to)).toBe("Eggs");
  }), 60_000);

  it("does not move cards without a saved place when the plan changes", () => withPanel({}, async (panel) => {
    await panel.page.evaluate(() => window.changeState((s) => {
      s.plan!.layout = {};
      s.plan!.wires.push({ ...s.plan!.wires[0]!, id: "zones-auto-clicker", to: "auto-clicker" });
    }));
    await panel.settle();
    expect(await titleAfterClick(panel, middle("eggs"))).toBe("Eggs");
  }), 60_000);

  it("follows the screen from top to bottom with Tab in a narrow tab", () => withPanel({ width: 700, height: 900 }, async ({ page }) => {
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    const parts: string[] = [];
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press("Tab");
      parts.push(await page.evaluate(() => {
        const on = document.activeElement!;
        return on.closest(".panel") ? "panel" : on.closest(".map-search") ? "search" : on.closest(".floater-top-left") ? "legend" : on.getAttribute("aria-label")!;
      }));
    }
    expect([...new Set(parts)]).toEqual(["Show the whole map", "search", "legend", "panel"]);
  }), 60_000);

  it.each([1280, 400])("keeps a long game name inside the panel at %i px", (width) => withPanel({ width }, async (panel) => {
    await panel.page.evaluate(() => window.changeState((s) => { s.plan!.game.name = "Tidebreak".repeat(8); }));
    await panel.settle();
    expect((await panel.check()).overflow).toEqual([]);
  }), 60_000);
});
