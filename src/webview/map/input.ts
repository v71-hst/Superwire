import type { Id } from "../../shared/types";
import type { Point, Side } from "./geometry";
import type { Hit } from "./hit";

/** What the pointer can do to the map. Points are in CSS pixels from the canvas's top left. */
export interface MapActions {
  hit(p: Point): Hit | null;
  hover(hit: Hit | null): void;
  select(hit: { node: Id } | { link: Id } | null): void;
  panBy(dx: number, dy: number): void;
  zoomBy(anchor: Point, factor: number, glide: boolean): void;
  dragStart(node: Id, p: Point): void;
  connectStart(node: Id, side: Side, p: Point): void;
  /** Moves the current card or new link. */
  moveTo(p: Point): void;
  /** Ends the current card or link drag, keeping its result or not. */
  finish(keep: boolean): void;
}

/** A press becomes a drag only after this many pixels, so a shaky click is still a click. */
const DRAG_START = 4;
/** One notch of a mouse wheel, as browsers report it on a page that is not zoomed. */
const NOTCH = 120;
/** VS Code's window.zoomLevel makes everything this much larger per level. */
const ZOOM_LEVEL = 1.2;

type Gesture =
  | { kind: "none" }
  | { kind: "press"; pointer: number; start: Point; hit: Hit | null; panOnly: boolean }
  | { kind: "pan"; pointer: number; last: Point }
  | { kind: "move"; pointer: number };

export function listen(canvas: HTMLCanvasElement, actions: MapActions, signal: AbortSignal): void {
  let gesture: Gesture = { kind: "none" };
  let wheel: { at: number; mouse: boolean } = { at: -Infinity, mouse: false };

  const place = (event: MouseEvent): Point => {
    const box = canvas.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  };
  const hoverAt = (p: Point): void => {
    const hit = actions.hit(p);
    actions.hover(hit);
    canvas.style.cursor = hit === null ? "grab" : "handle" in hit ? "crosshair" : "pointer";
  };
  const stop = (keep: boolean): void => {
    if (gesture.kind === "none") return;
    const { kind, pointer } = gesture;
    gesture = { kind: "none" };
    if (canvas.hasPointerCapture(pointer)) canvas.releasePointerCapture(pointer);
    if (kind === "move") actions.finish(keep);
  };

  canvas.style.touchAction = "none";
  canvas.addEventListener("pointerdown", (event) => {
    if (gesture.kind !== "none" || event.button > 1) return;
    // Keeps the middle button from starting the browser's own scrolling.
    if (event.button === 1) event.preventDefault();
    canvas.setPointerCapture(event.pointerId);
    const start = place(event);
    gesture = { kind: "press", pointer: event.pointerId, start, hit: actions.hit(start), panOnly: event.button === 1 };
  }, { signal });

  canvas.addEventListener("pointermove", (event) => {
    const p = place(event);
    if (gesture.kind === "none") return hoverAt(p);
    if (event.pointerId !== gesture.pointer) return;
    if (gesture.kind === "press") {
      const { start, hit, panOnly, pointer } = gesture;
      if (Math.hypot(p.x - start.x, p.y - start.y) < DRAG_START) return;
      if (hit && "node" in hit && !panOnly) {
        gesture = { kind: "move", pointer };
        if ("handle" in hit) actions.connectStart(hit.node, hit.handle, start);
        else actions.dragStart(hit.node, start);
        canvas.style.cursor = "handle" in hit ? "crosshair" : "grabbing";
      } else {
        gesture = { kind: "pan", pointer, last: start };
        actions.hover(null);
        canvas.style.cursor = "grabbing";
      }
    }
    if (gesture.kind === "pan") {
      actions.panBy(p.x - gesture.last.x, p.y - gesture.last.y);
      gesture.last = p;
    } else {
      actions.moveTo(p);
    }
  }, { signal });

  canvas.addEventListener("pointerup", (event) => {
    if (gesture.kind === "none" || event.pointerId !== gesture.pointer) return;
    if (gesture.kind === "press" && !gesture.panOnly) {
      const { hit } = gesture;
      actions.select(hit && "handle" in hit ? { node: hit.node } : hit);
    }
    stop(true);
    hoverAt(place(event));
  }, { signal });
  canvas.addEventListener("pointercancel", () => stop(false), { signal });
  canvas.addEventListener("lostpointercapture", () => stop(false), { signal });
  canvas.addEventListener("pointerleave", () => {
    if (gesture.kind === "none") actions.hover(null);
  }, { signal });

  // Escape first lets go of what is being dragged. Only then does it mean "go back" to the rest of the panel.
  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || gesture.kind !== "move") return;
    event.stopImmediatePropagation();
    event.preventDefault();
    stop(false);
  }, { signal, capture: true });

  canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    const p = place(event);
    // A trackpad pinch arrives as a wheel with Ctrl held.
    const fresh = event.timeStamp - wheel.at > 200;
    wheel = { at: event.timeStamp, mouse: fresh ? isMouseWheel(event, devicePixelRatio) : wheel.mouse };
    const lines = event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? 1 : 33;
    if (event.ctrlKey || event.metaKey || (wheel.mouse && !event.shiftKey)) {
      const speed = wheel.mouse ? 0.0022 : 0.01;
      actions.zoomBy(p, Math.exp(-event.deltaY * lines * speed), wheel.mouse);
    } else if (event.shiftKey && event.deltaX === 0) {
      actions.panBy(-event.deltaY * lines, 0);
    } else {
      actions.panBy(-event.deltaX * lines, -event.deltaY * lines);
    }
    if (gesture.kind === "none") hoverAt(p);
  }, { signal, passive: false });
}

type WheelMove = Pick<WheelEvent, "deltaMode" | "deltaX" | "deltaY"> & { wheelDeltaY?: number };

/** Mouse wheels move in whole notches and zoom; trackpads scroll smoothly and pan. `density` is devicePixelRatio. */
export function isMouseWheel(move: WheelMove, density: number): boolean {
  if (move.deltaMode !== 0) return true;
  const ticks = Math.abs(move.wheelDeltaY ?? 0);
  if (move.deltaX !== 0 || ticks === 0) return false;
  // A trackpad pinch always claims to be one whole notch, but barely moves.
  if (Math.abs(move.deltaY) < ticks / 4) return false;
  return pageZooms(density).some((zoom) => {
    // The browser divides a notch by the page zoom and drops the fraction.
    const notch = NOTCH / zoom, whole = Math.round(ticks / notch) * notch;
    return whole > 0 && ticks <= whole + 0.01 && ticks > whole - 1.01;
  });
}

/**
 * How far the page may be zoomed. A page cannot ask, it only knows zoom times display scaling.
 * Display scaling comes in quarters, and zoom in whole or half levels unless the total is an odd number.
 */
function pageZooms(density: number): number[] {
  const zooms = [1];
  const odd = Math.abs(density * 4 - Math.round(density * 4)) > 0.01;
  for (let display = 1; display <= 4; display += 0.25) {
    const zoom = density / display, halfLevels = (2 * Math.log(zoom)) / Math.log(ZOOM_LEVEL);
    if (odd || Math.abs(halfLevels - Math.round(halfLevels)) < 0.04) zooms.push(zoom);
  }
  return zooms;
}
