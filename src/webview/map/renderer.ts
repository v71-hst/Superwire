import type { CreateMapRenderer, MapRenderer, MapScene, MapTheme } from "../../shared/protocol";
import type { Id } from "../../shared/types";
import { between, fitTo, toWorld, zoomAt, type Camera, type Viewport } from "./camera";
import { boundsOf, cardRect, edgePoint, SIDES, type Point, type Side } from "./geometry";
import { boxAt, hitTest, type Hit } from "./hit";
import { listen, type MapActions } from "./input";
import { labelShapes, type MapLink, type MapNode } from "./labels";
import { makePalette } from "./palette";
import { Painter } from "./painter";
import { routeLinks, shape, type LabelSize, type LinkInput, type Route } from "./routing";
import { loadCanvasKit, softwareScreen, webglScreen, type Screen } from "./screen";

const GLIDE_MS = 280;
/** How quickly a wheel zoom catches up with the wheel. */
const ZOOM_EASE_MS = 55;
/** After the last zoom step, wait this long before redrawing all text at the new size. */
const SETTLE_MS = 110;
/** How long a dropped card holds its place while the plan catches up. */
const DROP_HOLD_MS = 3000;
/** A lost graphics context normally comes back at once. After this long, draw without it. */
const RESTORE_WAIT_MS = 2500;
/** Focusing never leaves cards too small to read when it can be helped. */
const FOCUS_SCALE = 0.85;

type Drag =
  | { kind: "card"; id: Id; grab: Point; start: Point }
  | { kind: "link"; from: Id; side: Side; to: Point; over: Id | null };
type Motion =
  | { kind: "glide"; from: Camera; to: Camera; began: number }
  | { kind: "zoom"; anchor: Point; to: number; last: number };

export const createMapRenderer: CreateMapRenderer = async (canvas, wasmUrl) => {
  const ck = await loadCanvasKit(wasmUrl);
  return new CanvasKitMap(ck, canvas);
};

class CanvasKitMap implements MapRenderer, MapActions {
  private screen: Screen | null = null;
  private painter: Painter | null = null;
  private listeners = new AbortController();
  private sizes: ResizeObserver | null = null;
  private restoreTimer: ReturnType<typeof setTimeout> | undefined;
  private settleTimer: ReturnType<typeof setTimeout> | undefined;
  private frameRequest = 0;
  private disposed = false;

  private view: Viewport = { width: 0, height: 0, inset: 0 };
  /** The canvas in device pixels. */
  private pixels = { width: 0, height: 0 };
  private camera: Camera = { x: 0, y: 0, scale: 1 };
  private motion: Motion | null = null;
  private lastZoom = -Infinity;
  private lastPan = -Infinity;
  /** True until the person moves the map, so it can keep itself fitted while the panel settles. */
  private fitted = true;
  private reducedMotion = false;
  /** Cards to focus once the canvas has a size. */
  private focusLater: Id[] | null = null;

  private nodes: MapNode[] = [];
  private links = new Map<Id, MapLink>();
  private routes: ReadonlyMap<Id, Route> = new Map();
  private routedFrom = "";
  private labelSizes = new Map<string, readonly LabelSize[]>();
  private readonly ruler = document.createElement("canvas").getContext("2d")!;
  private family = "system-ui, sans-serif";
  /** Cards that were just dropped, and where the plan last had them. */
  private readonly dropped = new Map<Id, { at: Point; was: Point; until: number }>();

  private hoverHit: Hit | null = null;
  private drag: Drag | null = null;
  private lastPointer: Point = { x: 0, y: 0 };

  private readonly selectListeners: ((hit: { node: Id } | { link: Id } | null) => void)[] = [];
  private readonly moveListeners: ((id: Id, x: number, y: number) => void)[] = [];
  private readonly connectListeners: ((from: Id, to: Id) => void)[] = [];

  constructor(private readonly ck: Awaited<ReturnType<typeof loadCanvasKit>>, private canvas: HTMLCanvasElement) {
    this.attach(canvas);
    this.startScreen();
  }

  // ---------- MapRenderer ----------

  setScene(scene: MapScene): void {
    const first = this.nodes.length === 0;
    const now = performance.now();
    this.nodes = scene.nodes.map((node) => {
      if (this.drag?.kind === "card" && this.drag.id === node.id) {
        const current = this.nodes.find((old) => old.id === node.id);
        return { ...node, x: current?.x ?? node.x, y: current?.y ?? node.y };
      }
      const drop = this.dropped.get(node.id);
      if (!drop) return node;
      if (now < drop.until && node.x === drop.was.x && node.y === drop.was.y) return { ...node, ...drop.at };
      this.dropped.delete(node.id);
      return node;
    });
    this.links = new Map(scene.links.map((link) => [link.id, link]));
    if (this.drag && !this.nodes.some((node) => node.id === (this.drag?.kind === "card" ? this.drag.id : this.drag?.from))) this.drag = null;
    this.route();
    // The pointer may be resting on the map, and this may have changed what is under it.
    if (this.hoverHit) this.hoverHit = this.hit(this.lastPointer);
    if (this.fitted && first) this.jumpToFit();
    this.invalidate();
  }

  setTheme(theme: MapTheme): void {
    this.reducedMotion = theme.reducedMotion;
    const palette = makePalette(theme);
    const family = getComputedStyle(this.canvas).fontFamily || this.family;
    if (family !== this.family) {
      this.family = family;
      this.labelSizes.clear();
      this.route();
    }
    if (this.painter) this.painter.setLook(palette, family);
    else this.painter = new Painter(this.ck, palette, family);
    this.invalidate();
  }

  setInset(left: number): void {
    if (left === this.view.inset) return;
    this.view = { ...this.view, inset: left };
    if (this.fitted) this.jumpToFit();
    this.invalidate();
  }

  focus(ids: Id[]): void {
    const wanted = new Set(ids);
    const area = boundsOf(this.nodes.filter((node) => wanted.has(node.id)).map(cardRect));
    if (!area) return;
    this.focusLater = this.view.width === 0 ? ids : null;
    if (this.focusLater) return;
    this.fitted = false;
    this.glideTo(fitTo(area, this.view, Math.max(FOCUS_SCALE, Math.min(this.camera.scale, 1.25))));
  }

  fit(): void {
    const area = boundsOf(this.nodes.map(cardRect));
    if (!area) return;
    this.fitted = true;
    this.glideTo(fitTo(area, this.view));
  }

  onSelect(listener: (hit: { node: Id } | { link: Id } | null) => void): void {
    this.selectListeners.push(listener);
  }
  onMove(listener: (id: Id, x: number, y: number) => void): void {
    this.moveListeners.push(listener);
  }
  onConnect(listener: (from: Id, to: Id) => void): void {
    this.connectListeners.push(listener);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detach();
    cancelAnimationFrame(this.frameRequest);
    clearTimeout(this.settleTimer);
    clearTimeout(this.restoreTimer);
    this.painter?.dispose();
    this.painter = null;
    this.screen?.dispose();
    this.screen = null;
  }

  // ---------- Pointer ----------

  hit(p: Point): Hit | null {
    this.lastPointer = p;
    const showing = this.hoverHit && "node" in this.hoverHit ? this.hoverHit.node : null;
    return hitTest(toWorld(this.camera, p), this.camera.scale, this.nodes, this.routes.values(), showing);
  }

  hover(hit: Hit | null): void {
    const same = JSON.stringify(hit) === JSON.stringify(this.hoverHit);
    this.hoverHit = hit;
    if (!same) this.invalidate();
  }

  select(hit: { node: Id } | { link: Id } | null): void {
    for (const listener of this.selectListeners) listener(hit);
  }

  panBy(dx: number, dy: number): void {
    this.userMoved();
    this.motion = null;
    this.lastPan = performance.now();
    this.camera = { ...this.camera, x: this.camera.x + dx, y: this.camera.y + dy };
    this.followPointer();
    this.invalidate();
  }

  zoomBy(anchor: Point, factor: number, glide: boolean): void {
    this.userMoved();
    const base = this.motion?.kind === "zoom" ? this.motion.to : this.camera.scale;
    const to = zoomAt(this.camera, anchor, base * factor).scale;
    if (glide && !this.reducedMotion) {
      this.motion = { kind: "zoom", anchor, to, last: performance.now() };
    } else {
      this.motion = null;
      this.lastZoom = performance.now();
      this.camera = zoomAt(this.camera, anchor, to);
      this.followPointer();
    }
    this.invalidate();
  }

  dragStart(id: Id, p: Point): void {
    const node = this.nodes.find((each) => each.id === id);
    if (!node) return;
    this.userMoved();
    this.motion = null;
    const at = toWorld(this.camera, p);
    this.drag = { kind: "card", id, grab: { x: at.x - node.x, y: at.y - node.y }, start: { x: node.x, y: node.y } };
    // The card in hand is drawn over the others.
    this.nodes = [...this.nodes.filter((each) => each !== node), node];
  }

  connectStart(id: Id, side: Side, p: Point): void {
    this.userMoved();
    this.motion = null;
    this.drag = { kind: "link", from: id, side, to: toWorld(this.camera, p), over: null };
  }

  moveTo(p: Point): void {
    this.lastPointer = p;
    const { drag } = this;
    if (!drag) return;
    const at = toWorld(this.camera, p);
    if (drag.kind === "card") {
      this.placeCard(drag.id, { x: Math.round(at.x - drag.grab.x), y: Math.round(at.y - drag.grab.y) });
    } else {
      drag.to = at;
      const over = boxAt(at, this.nodes)?.id ?? null;
      drag.over = over === drag.from ? null : over;
    }
    this.invalidate();
  }

  finish(keep: boolean): void {
    const { drag } = this;
    this.drag = null;
    if (!drag) return;
    if (drag.kind === "link") {
      if (keep && drag.over !== null) for (const listener of this.connectListeners) listener(drag.from, drag.over);
    } else {
      const node = this.nodes.find((each) => each.id === drag.id);
      if (!keep) this.placeCard(drag.id, drag.start);
      else if (node && (node.x !== drag.start.x || node.y !== drag.start.y)) {
        const at = { x: node.x, y: node.y };
        const was = this.dropped.get(drag.id)?.was ?? drag.start;
        this.dropped.set(drag.id, { at, was, until: performance.now() + DROP_HOLD_MS });
        for (const listener of this.moveListeners) listener(drag.id, at.x, at.y);
      }
      this.route();
    }
    this.invalidate();
  }

  /** Keeps whatever is being dragged under the pointer when the map moves beneath it. */
  private followPointer(): void {
    if (this.drag) this.moveTo(this.lastPointer);
  }

  private userMoved(): void {
    this.fitted = false;
  }

  // ---------- Scene ----------

  private placeCard(id: Id, at: Point): void {
    this.nodes = this.nodes.map((node) => (node.id === id ? { ...node, ...at } : node));
    this.routes = routeLinks(this.nodes, this.linkInputs(), { routes: this.routes, moved: id });
    this.routedFrom = "";
  }

  /** Finding routes is the slowest step, and most new states only change text or marks. */
  private route(): void {
    const links = this.linkInputs();
    const key = JSON.stringify([
      this.nodes.map(({ id, x, y }) => [id, x, y]).sort(), links.map(({ id, from, to, labels }) => [id, from, to, labels.map(({ w }) => w)]),
    ]);
    if (key === this.routedFrom) return;
    this.routes = routeLinks(this.nodes, links);
    this.routedFrom = key;
  }

  private linkInputs(): LinkInput[] {
    return [...this.links.values()].map((link) => {
      const key = `${link.label}|${link.no !== undefined}|${link.tone}`;
      let labels = this.labelSizes.get(key);
      if (!labels) this.labelSizes.set(key, labels = labelShapes(this.ruler, link, this.family));
      return { id: link.id, from: link.from, to: link.to, labels };
    });
  }

  // ---------- Camera ----------

  private jumpToFit(): void {
    const area = boundsOf(this.nodes.map(cardRect));
    if (!area || this.view.width === 0) return;
    this.motion = null;
    this.camera = fitTo(area, this.view);
  }

  private glideTo(to: Camera): void {
    if (this.reducedMotion || this.view.width === 0) {
      this.motion = null;
      this.camera = to;
    } else {
      this.motion = { kind: "glide", from: this.camera, to, began: performance.now() };
    }
    this.invalidate();
  }

  /** Advances the camera. Returns true while there is more to come. */
  private step(now: number): boolean {
    const { motion } = this;
    if (!motion) return false;
    if (motion.kind === "glide") {
      const t = Math.min(1, Math.max(0, (now - motion.began) / GLIDE_MS));
      this.camera = between(motion.from, motion.to, this.view, 1 - Math.pow(1 - t, 3));
      if (t >= 1) this.motion = null;
    } else {
      const share = 1 - Math.exp(-Math.max(0, now - motion.last) / ZOOM_EASE_MS);
      motion.last = now;
      const left = Math.log(motion.to / this.camera.scale);
      const arrived = Math.abs(left) < 0.002;
      this.camera = zoomAt(this.camera, motion.anchor, arrived ? motion.to : this.camera.scale * Math.exp(left * share));
      if (arrived) this.motion = null;
    }
    this.followPointer();
    return this.motion !== null;
  }

  // ---------- Frames ----------

  private invalidate(): void {
    if (this.disposed || this.frameRequest !== 0) return;
    this.frameRequest = requestAnimationFrame(() => {
      this.frameRequest = 0;
      this.render();
    });
  }

  private render(): void {
    const now = performance.now();
    const moving = this.step(now);
    if (!this.screen || !this.painter || this.pixels.width === 0) return;
    const still = !moving && now - this.lastZoom >= SETTLE_MS;
    const exact = still && this.drag === null && now - this.lastPan >= SETTLE_MS;
    const { atlas } = this.screen;
    // Without a graphics card, moving would stutter at full sharpness, so the map gets that back when it rests.
    const share = atlas || exact ? 1 : Math.min(1, this.view.width / this.pixels.width);
    const width = Math.round(this.pixels.width * share), height = Math.round(this.pixels.height * share);
    const density = width / this.view.width;
    let behind = false;
    try {
      const canvas = this.screen.begin(width, height);
      behind = this.painter.draw(canvas, {
        camera: this.camera, view: this.view, density, nodes: this.nodes, links: this.links, routes: this.routes,
        hover: this.hoverHit && "node" in this.hoverHit ? this.hoverHit.node : null,
        hoverHandle: this.hoverHit && "handle" in this.hoverHit ? this.hoverHit.handle : null,
        dragging: this.drag?.kind === "card" ? this.drag.id : null,
        connecting: this.connecting(),
        atlas, snap: still || !atlas, exact,
        // Stretching costs nothing on a graphics card. In memory it is ten times slower than copying, so there it is only for zooming.
        nearly: atlas ? !exact : !still,
      });
      this.screen.end();
    } catch (error) {
      if (!atlas) throw error;
      this.useSoftware();
      return;
    }
    if (moving || behind) this.invalidate();
    else if (!exact) {
      clearTimeout(this.settleTimer);
      this.settleTimer = setTimeout(() => this.invalidate(), SETTLE_MS);
    }
  }

  private connecting() {
    if (this.drag?.kind !== "link") return null;
    const { from, side, to, over } = this.drag;
    const source = this.nodes.find((node) => node.id === from), target = this.nodes.find((node) => node.id === over);
    if (!source) return null;
    const start = edgePoint(source, side);
    const gap = (each: Side, at: Point) => Math.hypot(at.x - start.x, at.y - start.y) + (each === side ? 40 : 0);
    const nearest = SIDES.toSorted((a, b) => gap(a, target ? edgePoint(target, a) : start) - gap(b, target ? edgePoint(target, b) : start))[0]!;
    const towards: Side = Math.abs(to.x - start.x) > Math.abs(to.y - start.y)
      ? (to.x > start.x ? "left" : "right") : (to.y > start.y ? "top" : "bottom");
    return {
      from, over,
      curve: target ? shape(start, side, edgePoint(target, nearest), nearest, 4) : shape(start, side, to, towards, 0),
    };
  }

  // ---------- The canvas element and its context ----------

  private attach(canvas: HTMLCanvasElement): void {
    this.canvas = canvas;
    this.listeners = new AbortController();
    const { signal } = this.listeners;
    listen(canvas, this, signal);
    canvas.addEventListener("webglcontextlost", (event) => {
      // Without this the browser never gives the context back.
      event.preventDefault();
      this.screen?.dispose();
      this.screen = null;
      clearTimeout(this.restoreTimer);
      this.restoreTimer = setTimeout(() => this.useSoftware(), RESTORE_WAIT_MS);
    }, { signal });
    canvas.addEventListener("webglcontextrestored", () => {
      clearTimeout(this.restoreTimer);
      this.startScreen();
      this.invalidate();
    }, { signal });

    this.sizes = new ResizeObserver(([entry]) => entry && this.resized(entry));
    try {
      // Whole device pixels as the browser lays them out. Multiplying by devicePixelRatio can be one off, which blurs.
      this.sizes.observe(canvas, { box: "device-pixel-content-box" });
    } catch {
      this.sizes.observe(canvas);
    }
  }

  private detach(): void {
    this.listeners.abort();
    this.sizes?.disconnect();
    this.sizes = null;
  }

  private resized(entry: ResizeObserverEntry): void {
    const { width, height } = entry.contentRect;
    const first = this.view.width === 0;
    const exact = entry.devicePixelContentBoxSize?.[0];
    // Emulated screens report this box in CSS pixels, so it only counts when it agrees with the usual sum.
    const whole = (css: number, reported = Infinity) =>
      Math.abs(reported - css * devicePixelRatio) < 2 ? reported : Math.round(css * devicePixelRatio);
    this.pixels = { width: whole(width, exact?.inlineSize), height: whole(height, exact?.blockSize) };
    if (this.pixels.width === 0 || this.pixels.height === 0) {
      this.pixels = { width: 0, height: 0 };
      return;
    }
    this.view = { ...this.view, width, height };
    if (this.fitted || first) this.jumpToFit();
    if (this.focusLater) this.focus(this.focusLater);
    // Drawing now, before the browser paints, avoids a blank flash while the tab is being resized.
    this.render();
  }

  private startScreen(): void {
    let screen: Screen | null = null;
    try {
      screen = webglScreen(this.ck, this.canvas);
    } catch {
      // A canvas that has had WebGL can never be drawn on any other way, so a fresh one takes its place.
      this.useSoftware();
      return;
    }
    this.screen = screen ?? softwareScreen(this.ck, this.canvas);
  }

  private useSoftware(): void {
    if (this.disposed) return;
    this.screen?.dispose();
    const old = this.canvas;
    const fresh = old.cloneNode(false) as HTMLCanvasElement;
    this.detach();
    old.replaceWith(fresh);
    this.attach(fresh);
    this.screen = softwareScreen(this.ck, fresh);
    this.invalidate();
  }
}
