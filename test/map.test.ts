import { afterEach, describe, expect, it } from "vitest";
import type { PanelState } from "../src/shared/protocol";
import { buildScene } from "../src/webview/main";
import { Shelves } from "../src/webview/map/atlas";
import { between, clearArea, fitTo, MAX_SCALE, MIN_SCALE, toScreen, toWorld, visibleWorld, zoomAt } from "../src/webview/map/camera";
import { boundsOf, CARD, cardRect, contains, edgePoint, overlaps, type Point } from "../src/webview/map/geometry";
import { hitTest, visibleBoxes, visibleRoutes } from "../src/webview/map/hit";
import { isMouseWheel } from "../src/webview/map/input";
import { cardGrid, labelShapes, type MapLink } from "../src/webview/map/labels";
import { parseColor } from "../src/webview/map/palette";
import { LABEL_HEIGHT, routeLinks, type Box, type LinkInput, type Route } from "../src/webview/map/routing";
import { large, tidebreak } from "./fixtures/tidebreak";
import { openPanel } from "./harness/panel.mjs";

const box = (id: string, x: number, y: number): Box => ({ id, x, y });
const link = (from: string, to: string, labelWidth = 60, id = `${from}-${to}`): LinkInput => ({ id, from, to, labels: [{ w: labelWidth, h: LABEL_HEIGHT }] });
const onlyRoute = (boxes: Box[], one: LinkInput): Route => routeLinks(boxes, [one]).get(one.id)!;
const view = { width: 1600, height: 900, inset: 376 };

describe("camera", () => {
  it("keeps the point under the pointer still while zooming, even at the limits", () => {
    const camera = { x: 120, y: -40, scale: 0.8 }, pointer = { x: 700, y: 300 };
    const before = toWorld(camera, pointer);
    for (const scale of [1.7, 0.001, 900]) {
      const zoomed = zoomAt(camera, pointer, scale);
      expect(zoomed.scale).toBeGreaterThanOrEqual(MIN_SCALE);
      expect(zoomed.scale).toBeLessThanOrEqual(MAX_SCALE);
      expect(toWorld(zoomed, pointer).x).toBeCloseTo(before.x);
      expect(toWorld(zoomed, pointer).y).toBeCloseTo(before.y);
    }
  });

  it("fits a large map inside the space the panel leaves free", () => {
    const area = { x: -500, y: 200, w: 5000, h: 1200 };
    const camera = fitTo(area, view);
    const start = toScreen(camera, area), end = toScreen(camera, { x: area.x + area.w, y: area.y + area.h });
    expect(start.x).toBeGreaterThan(view.inset);
    expect(end.x).toBeLessThan(view.width);
    expect(start.y).toBeGreaterThan(0);
    expect(end.y).toBeLessThan(view.height);
  });

  it.each([[1440, 760, 60], [1230, 600, 112], [1100, 600, 112], [900, 600, 146]])("keeps a tall map clear of the bars at the top of a %i x %i tab", (width, height, bars) => {
    const area = { x: 0, y: -300, w: 900, h: 1400 };
    const camera = fitTo(area, { width, height, inset: 392 });
    expect(toScreen(camera, area).y).toBeGreaterThanOrEqual(bars + 8);
    expect(toScreen(camera, { x: 0, y: 1100 }).y).toBeLessThan(height);
  });

  it("shows all of a map that needs to be smaller than a person can zoom, and does not jump when they then zoom", () => {
    const area = { x: 0, y: 0, w: 20000, h: 3000 }, narrow = { width: 700, height: 414, inset: 0 };
    const camera = fitTo(area, narrow);
    expect(camera.scale).toBeLessThan(MIN_SCALE);
    expect(toScreen(camera, area).x).toBeGreaterThan(0);
    expect(toScreen(camera, { x: area.w, y: 0 }).x).toBeLessThan(narrow.width);
    expect(zoomAt(camera, { x: 350, y: 200 }, camera.scale * 1.1).scale).toBeCloseTo(camera.scale * 1.1);
    expect(zoomAt(camera, { x: 350, y: 200 }, camera.scale / 2).scale).toBeCloseTo(camera.scale);
  });

  it("does not blow up a small map, and centres it in the free space", () => {
    const camera = fitTo({ x: 0, y: 0, w: 240, h: 64 }, view);
    expect(camera.scale).toBe(1);
    expect(toScreen(camera, { x: 120, y: 32 })).toEqual({ x: 376 + (1600 - 376) / 2, y: 450 });
  });

  it("ignores a panel that covers nearly the whole width", () => {
    expect(clearArea({ width: 500, height: 800, inset: 376 })).toEqual({ x: 0, y: 0, w: 500, h: 800 });
  });

  it("starts and ends a glide exactly on the two views", () => {
    const from = { x: 10, y: 20, scale: 0.5 }, to = { x: -300, y: 80, scale: 1.2 };
    expect(between(from, to, view, 1)).toBe(to);
    const start = between(from, to, view, 0);
    expect(start.x).toBeCloseTo(from.x);
    expect(start.y).toBeCloseTo(from.y);
  });
});

describe("routing", () => {
  it("draws a straight line between cards in a row or a column", () => {
    const across = onlyRoute([box("a", 0, 0), box("b", 500, 0)], link("a", "b"));
    expect([across.fromSide, across.toSide]).toEqual(["right", "left"]);
    expect(new Set(across.points.map((p) => Math.round(p.y)))).toEqual(new Set([32]));
    const down = onlyRoute([box("a", 0, 0), box("b", 40, 400)], link("a", "b"));
    expect([down.fromSide, down.toSide]).toEqual(["bottom", "top"]);
    expect(new Set(down.points.map((p) => Math.round(p.x))).size).toBe(1);
  });

  it("goes around a card that is in the way", () => {
    const boxes = [box("a", 0, 0), box("wall", 400, 0), box("b", 800, 0)];
    const route = onlyRoute(boxes, link("a", "b"));
    expect(route.points.some((p) => contains(cardRect(boxes[1]!), p))).toBe(false);
  });

  it("gives links that share an edge their own spot, in the order of where they lead", () => {
    const boxes = [box("low", 0, 400), box("high", 0, 0), box("middle", 0, 200), box("hub", 500, 200)];
    const routes = routeLinks(boxes, [link("low", "hub"), link("high", "hub"), link("middle", "hub")]);
    const ends = ["high-hub", "middle-hub", "low-hub"].map((id) => routes.get(id)!).filter((route) => route.toSide === "left");
    const heights = ends.map((route) => route.curve.d.y);
    expect(ends.length).toBeGreaterThan(1);
    expect(new Set(heights).size).toBe(ends.length);
    expect(heights).toEqual([...heights].sort((a, b) => a - b));
  });

  it("keeps two links between the same cards apart", () => {
    const routes = routeLinks([box("a", 0, 0), box("b", 0, 400)], [link("a", "b", 60, "one"), link("b", "a", 60, "two")]);
    const one = routes.get("one")!, two = routes.get("two")!;
    expect(Math.abs(one.curve.a.x - two.curve.d.x)).toBeGreaterThan(20);
    expect(overlaps(one.label!, two.label!)).toBe(false);
  });

  it("moves labels off each other, off cards and off other links when there is room", () => {
    // Two long links that cross in the middle, where both labels would like to sit.
    const boxes = [box("a", 0, 0), box("b", 1200, 600), box("c", 0, 600), box("d", 1200, 0)];
    const routes = [...routeLinks(boxes, [link("a", "b", 80), link("c", "d", 80)]).values()];
    const [first, second] = [routes[0]!, routes[1]!];
    expect(overlaps(first.label!, second.label!)).toBe(false);
    expect(first.points.some((p) => contains(second.label!, p))).toBe(false);
    expect(second.points.some((p) => contains(first.label!, p))).toBe(false);
    for (const each of boxes) for (const route of routes) expect(overlaps(cardRect(each), route.label!)).toBe(false);
  });

  it("takes a narrower label when the best one does not fit between two cards", () => {
    const boxes = [box("a", 0, 0), box("b", 376, 0)];
    const labels = [{ w: 142, h: 26 }, { w: 82, h: 42 }, { w: 60, h: 42, cut: true }];
    const near = onlyRoute(boxes, { id: "near", from: "a", to: "b", labels });
    expect(near.labelShape).toBe(1);
    for (const each of boxes) expect(overlaps(cardRect(each), near.label!)).toBe(false);
    const roomy = onlyRoute([box("a", 0, 0), box("b", 600, 0)], { id: "roomy", from: "a", to: "b", labels });
    expect(roomy.labelShape).toBe(0);
  });

  it("leaves out links with a missing end and draws a system that affects itself", () => {
    const routes = routeLinks([box("a", 0, 0)], [link("a", "gone"), link("a", "a")]);
    expect([...routes.keys()]).toEqual(["a-a"]);
    expect(routes.get("a-a")!.points.some((p) => !contains(cardRect({ x: 0, y: 0 }), p, 20))).toBe(true);
  });

  it("holds links elsewhere on the map still while a card is dragged", () => {
    const boxes = [box("a", 0, 0), box("b", 500, 300), box("far", 0, 2000), box("away", 500, 2200)];
    const links = [link("a", "b"), link("far", "away")];
    const before = routeLinks(boxes, links);
    const after = routeLinks(boxes.map((each) => (each.id === "a" ? box("a", 900, 700) : each)), links, { routes: before, moved: "a" });
    expect(after.get("far-away")).toBe(before.get("far-away"));
    expect(after.get("a-b")).not.toBe(before.get("a-b"));
    expect(contains(cardRect({ x: 900, y: 700 }), after.get("a-b")!.curve.a, 1)).toBe(true);
  });
});

describe("hit testing", () => {
  const boxes = [box("under", 0, 0), box("over", 100, 20), box("b", 600, 0)];
  const routes = routeLinks(boxes, [link("under", "b")]);
  const at = (p: Point, showing: string | null = null, scale = 1) => hitTest(p, scale, boxes, routes.values(), showing);

  it("picks the card drawn on top", () => {
    expect(at({ x: 150, y: 40 })).toEqual({ node: "over" });
    expect(at({ x: 20, y: 10 })).toEqual({ node: "under" });
  });

  it("only offers edge handles on the card that shows them", () => {
    const handle = edgePoint(boxes[2]!, "right");
    const outside = { x: handle.x + 6, y: handle.y };
    expect(at(outside)).toBeNull();
    expect(at(outside, "b")).toEqual({ handle: "right", node: "b" });
  });

  it("lets a card that is tiny on screen be picked up by its middle, and still offers its handles from outside", () => {
    const { x, y } = boxes[2]!;
    for (const dx of [-60, 0, 40]) expect(at({ x: x + CARD.w / 2 + dx, y: y + CARD.h / 2 }, "b", 0.15)).toEqual({ node: "b" });
    expect(at({ x: x + CARD.w + 40, y: y + CARD.h / 2 }, "b", 0.15)).toEqual({ handle: "right", node: "b" });
  });

  it("finds a link by its line and by its label, with the same reach on screen at any zoom", () => {
    const route = routes.get("under-b")!;
    const label = route.label!;
    expect(at({ x: label.x + 3, y: label.y + 3 })).toEqual({ link: "under-b" });
    const p = route.points[Math.floor(route.points.length * 0.85)]!;
    const near = { x: p.x, y: p.y + 12 };
    expect(at(near)).toBeNull();
    expect(at(near, null, 0.4)).toEqual({ link: "under-b" });
  });
});

describe("what gets drawn", () => {
  it("keeps cards that touch the screen and drops the rest", () => {
    const camera = { x: 0, y: 0, scale: 0.5 };
    const area = visibleWorld(camera, { width: 400, height: 300, inset: 0 });
    const boxes = [box("in", 100, 100), box("edge", -CARD.w + 1, 0), box("out", 801, 0), box("below", 0, 601)];
    expect(visibleBoxes(boxes, area).map((each) => each.id)).toEqual(["in", "edge"]);
  });

  it("keeps a link that crosses the screen when both of its cards are outside", () => {
    const routes = routeLinks([box("a", -1000, 100), box("b", 1500, 100)], [link("a", "b")]);
    expect(visibleRoutes(routes.values(), { x: 0, y: 0, w: 400, h: 300 })).toHaveLength(1);
    expect(visibleRoutes(routes.values(), { x: 0, y: 800, w: 400, h: 300 })).toHaveLength(0);
  });

  it("has no bounds for an empty map", () => {
    expect(boundsOf([])).toBeNull();
  });
});

describe("colours", () => {
  it("reads the forms the panel uses and refuses others by name", () => {
    expect(parseColor("#FFFFFF14")[3]).toBeCloseTo(0.078, 2);
    expect(parseColor("#abc")).toEqual(parseColor("#AABBCC"));
    expect(parseColor(" rgba(255, 0, 0, 0.5)")).toEqual([1, 0, 0, 0.5]);
    expect(parseColor("rgb(255 0 0 / 50%)")).toEqual([1, 0, 0, 0.5]);
    expect(() => parseColor("tomato")).toThrow(/tomato/);
  });
});

describe("telling a mouse wheel from a trackpad", () => {
  const wheel = (deltaY: number, wheelDeltaY: number, density = 1) => isMouseWheel({ deltaMode: 0, deltaX: 0, deltaY, wheelDeltaY }, density);

  it("knows a wheel notch at any display scaling and VS Code zoom level", () => {
    for (const density of [1, 1.25, 1.5, 2]) expect(wheel(100, -120, density)).toBe(true);
    // Zoom level 1 and 2, as Edge reports them, on a plain and on a 125% display.
    expect(wheel(83.3, -99, 1.2000000476837158)).toBe(true);
    expect(wheel(-83.3, 199, 1.2000000476837158)).toBe(true);
    expect(wheel(69.4, -83, 1.440000057220459)).toBe(true);
    expect(wheel(83.3, -99, 1.5)).toBe(true);
    expect(wheel(120, -144, 1 / 1.2)).toBe(true);
  });

  it("does not take scrolling with two fingers or a pinch for a wheel", () => {
    for (const density of [1, 1.2, 1.44, 1.5, 2]) for (const move of [3, 17, 40, 66]) expect(wheel(move, -move, density)).toBe(false);
    // A pinch claims a whole notch while it barely moves.
    expect(wheel(-1.47, 120)).toBe(false);
    expect(wheel(-1.88, 99, 1.2)).toBe(false);
    expect(isMouseWheel({ deltaMode: 0, deltaX: 4, deltaY: 100, wheelDeltaY: -120 }, 1)).toBe(false);
  });
});

describe("drawing cards", () => {
  it("makes every card a whole number of pixels, so its edges stay sharp at any zoom", () => {
    for (const density of [1, 1.25, 2]) {
      for (const zoom of [0.15, 0.6, 0.83, 1, 1.1]) {
        const scale = zoom * density, grid = cardGrid(scale, density);
        for (const size of Object.values(grid)) expect(size * scale).toBeCloseTo(Math.round(size * scale), 6);
        expect(grid.line * scale).toBeGreaterThanOrEqual(1);
        expect(Math.abs(grid.w - CARD.w) * scale).toBeLessThanOrEqual(0.5);
      }
    }
  });

  it("gives images that share a texture places that never touch, and says when it is full", () => {
    const shelves = new Shelves(512);
    const taken: { x: number; y: number; w: number; h: number }[] = [];
    for (let i = 0; ; i++) {
      const [w, h] = [[148, 69], [108, 29], [36, 10]][i % 3]! as [number, number];
      const spot = shelves.take(w, h);
      if (!spot) break;
      const area = { ...spot, w: w + 1, h: h + 1 };
      expect(area.x + w <= 512 && area.y + h <= 512).toBe(true);
      expect(taken.some((other) => overlaps(other, area))).toBe(false);
      taken.push(area);
    }
    expect(taken.length).toBeGreaterThan(20);
    shelves.clear();
    expect(shelves.take(512, 512)).toEqual({ x: 0, y: 0 });
    expect(shelves.take(600, 10)).toBeNull();
  });

  it("offers a label on two lines without losing words before it cuts any", () => {
    // Every letter is 7 wide.
    const pen = { font: "", measureText: (text: string) => ({ width: text.length * 7 }) } as unknown as CanvasRenderingContext2D;
    const wire = (label: string, no?: number): MapLink => ({ id: "w", from: "a", to: "b", label, tone: "normal", ...(no ? { no } : {}) });
    const shapes = labelShapes(pen, wire("gives a big reward to"), "sans");
    expect(shapes[0]!.lines).toEqual(["gives a big reward to"]);
    expect(shapes[1]!.lines).toEqual(["gives a big", "reward to"]);
    expect(shapes.slice(0, 2).some((shape) => shape.cut)).toBe(false);
    expect(shapes.slice(2).every((shape) => shape.cut)).toBe(true);
    const widths = shapes.map((shape) => shape.w);
    expect(widths).toEqual([...new Set(widths)].sort((a, b) => b - a));
    // Whatever happens to the words, a problem keeps its number.
    expect(labelShapes(pen, wire("sells an extra slot for", 4), "sans").at(-1)!.lines).toEqual([]);
    expect(labelShapes(pen, wire(""), "sans")).toEqual([]);
  });
});

describe("in the panel", () => {
  let panel: Awaited<ReturnType<typeof openPanel>> | undefined;
  afterEach(async () => { await panel?.close(); panel = undefined; });

  /** Where a spot on a card is on screen, as long as nobody has moved the fitted map. */
  const spot = (state: PanelState, size: { width: number; height: number }, id: string, dx: number, dy: number): Point => {
    const { nodes } = buildScene(state.plan!, { at: "map" }, null);
    const camera = fitTo(boundsOf(nodes.map(cardRect))!, { ...size, inset: 392 });
    const node = nodes.find((each) => each.id === id)!;
    return toScreen(camera, { x: node.x + dx, y: node.y + dy });
  };

  it("moves a card dragged by its middle on a map of 300 systems", async () => {
    const size = { width: 1600, height: 900 };
    panel = await openPanel({ fixture: "large", ...size });
    const { page } = panel, middle = spot(large(), size, "system-150", CARD.w / 2, CARD.h / 2);
    // Coming to rest on it first shows its handles.
    await page.mouse.move(middle.x - 8, middle.y);
    await page.mouse.move(middle.x, middle.y);
    await page.mouse.down();
    await page.mouse.move(middle.x + 20, middle.y + 9, { steps: 4 });
    await page.mouse.up();
    await panel.settle();
    expect(await page.evaluate(() => window.sentActions)).toMatchObject([{ do: "move", system: "system-150" }]);
    expect(panel.errors).toEqual([]);
  }, 60_000);

  it("keeps the handle under a resting pointer when new state arrives", async () => {
    const size = { width: 1440, height: 900 };
    panel = await openPanel(size);
    const { page } = panel, eggs = spot(tidebreak(), size, "eggs", CARD.w, CARD.h / 2), pets = spot(tidebreak(), size, "pets", 60, 40);
    await page.mouse.move(eggs.x - 15, eggs.y);
    await page.mouse.move(eggs.x + 3, eggs.y);
    await page.evaluate(() => window.changeState(() => undefined));
    await panel.settle();
    await page.mouse.down();
    await page.mouse.move(pets.x, pets.y, { steps: 5 });
    await page.mouse.up();
    await page.getByRole("dialog").getByText("Connect Eggs to Pets").waitFor({ timeout: 3000 });
  }, 60_000);

  it("draws without a graphics card when WebGL is lost, at lower density only while the map moves", async () => {
    panel = await openPanel({ width: 1200, height: 700, scale: 2 });
    const { page } = panel;
    const wide = () => page.evaluate(() => document.querySelector("canvas")!.width);
    await page.evaluate(() => document.querySelector("canvas")!.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext());
    await page.waitForTimeout(3200);
    expect(await page.evaluate(() => document.querySelector("canvas")!.getContext("webgl2"))).toBeNull();
    expect(await wide()).toBe(2400);
    await page.mouse.move(700, 650);
    await page.mouse.down();
    await page.mouse.move(740, 640, { steps: 5 });
    await page.waitForTimeout(40);
    expect(await wide()).toBe(1200);
    await page.mouse.up();
    await panel.settle();
    expect(await wide()).toBe(2400);
    expect(panel.errors).toEqual([]);
  }, 60_000);
});
