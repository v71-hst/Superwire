import type { Canvas, CanvasKit, Paint, Path } from "canvaskit-wasm";
import type { Id } from "../../shared/types";
import { toScreen, visibleWorld, type Camera, type Viewport } from "./camera";
import type { Atlas, Placed } from "./atlas";
import { CARD, edgePoint, inflate, SIDES, type Point, type Side } from "./geometry";
import { visibleBoxes, visibleRoutes } from "./hit";
import {
  cardGrid, drawBadge, drawCardBody, drawCardContent, drawLinkLabel, isProblem, labelShapes, PIN, pinKind, SHADOW_ROOM,
  type CardBody, type MapLink, type MapNode,
} from "./labels";
import type { Palette, Rgba } from "./palette";
import { LABEL_HEIGHT, type Curve, type Route } from "./routing";
import { Sprites } from "./sprites";

export interface Frame {
  camera: Camera;
  view: Viewport;
  /** Device pixels per CSS pixel. */
  density: number;
  nodes: readonly MapNode[];
  links: ReadonlyMap<Id, MapLink>;
  routes: ReadonlyMap<Id, Route>;
  hover: Id | null;
  hoverHandle: Side | null;
  dragging: Id | null;
  connecting: { curve: Curve; from: Id; over: Id | null } | null;
  /** Null when drawing in memory, without a graphics card. */
  atlas: Atlas | null;
  /** Puts everything on whole pixels. Off while zooming or gliding, where it would make cards jitter. */
  snap: boolean;
  /** False during any movement: images may be a moment late. */
  exact: boolean;
  /** True while images of nearly the right size will do. */
  nearly: boolean;
}

/** Below this zoom small text cannot be read, so cards show only a larger name. */
const FAR_SCALE = 0.55;
const DOT_STEP = 24;
/** Size of a connect handle on screen. On a card that is itself only a few pixels high it shrinks along. */
const HANDLE_RADIUS = 5;

export class Painter {
  private readonly sprites: Sprites;
  private readonly fill: Paint;
  private readonly stroke: Paint;
  private readonly picture: Paint;
  private readonly paths = new Map<Id, { route: Route; path: Path }>();
  private palette!: Palette;
  private family = "";
  private dots = { key: "", from: new Float32Array(), to: new Float32Array() };

  constructor(private readonly ck: CanvasKit, palette: Palette, family: string) {
    this.sprites = new Sprites(ck);
    this.fill = new ck.Paint();
    this.fill.setAntiAlias(true);
    this.stroke = this.fill.copy();
    this.stroke.setStyle(ck.PaintStyle.Stroke);
    this.stroke.setStrokeCap(ck.StrokeCap.Round);
    this.stroke.setStrokeJoin(ck.StrokeJoin.Round);
    this.picture = new ck.Paint();
    this.setLook(palette, family);
  }

  setLook(palette: Palette, family: string): void {
    this.palette = palette;
    this.family = family;
    this.sprites.clear();
  }

  /** Draws one frame. Returns true if some text is still waiting to be redrawn sharply. */
  draw(canvas: Canvas, frame: Frame): boolean {
    this.sprites.startFrame(frame.exact, frame.nearly);
    const area = visibleWorld(frame.camera, frame.view);
    const scale = frame.camera.scale * frame.density;
    const far = frame.camera.scale < FAR_SCALE;
    const routes = visibleRoutes(frame.routes.values(), area);

    canvas.clear(this.palette.bg);
    this.drawDots(canvas, frame);
    canvas.save();
    canvas.translate(frame.camera.x * frame.density, frame.camera.y * frame.density);
    canvas.scale(scale, scale);
    this.forgetPaths(frame.routes);
    for (const route of routes) this.drawLink(canvas, route, frame.links.get(route.id)!, frame);
    canvas.restore();
    for (const route of routes) this.drawLabel(canvas, route, frame.links.get(route.id)!, far, frame);

    const nodes = visibleBoxes(frame.nodes, inflate(area, SHADOW_ROOM));
    const cards = nodes.flatMap((node) => this.cardImages(node, far, frame));
    if (!frame.atlas?.draw(canvas, cards, this.picture)) for (const card of cards) this.drawSprite(canvas, card, frame);
    if (frame.connecting) this.drawConnecting(canvas, frame.connecting.curve, frame);
    const hovered = frame.connecting || frame.dragging !== null ? undefined : nodes.find((node) => node.id === frame.hover);
    if (hovered) this.drawHandles(canvas, hovered, frame);

    this.sprites.endFrame();
    return this.sprites.behind;
  }

  dispose(): void {
    this.sprites.clear();
    for (const { path } of this.paths.values()) path.delete();
    this.paths.clear();
    this.fill.delete();
    this.stroke.delete();
    this.picture.delete();
  }

  /** A map point in device pixels, on a whole pixel when nothing is zooming so that edges and text stay sharp. */
  private place(p: Point, { camera, density, snap }: Frame): Point {
    const at = toScreen(camera, p);
    const x = at.x * density, y = at.y * density;
    return snap ? { x: Math.round(x), y: Math.round(y) } : { x, y };
  }

  private drawDots(canvas: Canvas, frame: Frame): void {
    const { camera, density, view } = frame;
    let step = DOT_STEP;
    while (step * camera.scale < 16) step *= 2;
    const gap = step * camera.scale * density;
    const columns = Math.ceil((view.width * density) / gap) + 2, rows = Math.ceil((view.height * density) / gap) + 2;
    const size = 5;
    const dot = this.sprites.get("dot", "", size, size, density, (pen) => {
      pen.fillStyle = this.palette.theme.dot;
      pen.beginPath();
      pen.arc(size / 2, size / 2, 1, 0, Math.PI * 2);
      pen.fill();
    });
    if (!dot) return;

    const key = `${gap}|${columns}|${rows}|${dot.width}`;
    if (this.dots.key !== key) {
      const from = new Float32Array(columns * rows * 4), to = new Float32Array(columns * rows * 4);
      for (let i = 0; i < columns * rows; i++) {
        from.set([0, 0, dot.width, dot.height], i * 4);
        to.set([1, 0, (i % columns) * gap, Math.floor(i / columns) * gap], i * 4);
      }
      this.dots = { key, from, to };
    }
    const phase = (offset: number) => {
      const start = (((offset * density) % gap) + gap) % gap - gap - dot.width / 2;
      return frame.snap ? Math.round(start) : start;
    };
    canvas.save();
    canvas.translate(phase(camera.x), phase(camera.y));
    canvas.drawAtlas(dot.image, this.dots.from, this.dots.to, this.picture, this.ck.BlendMode.SrcOver, null, this.linear());
    canvas.restore();
  }

  private drawLink(canvas: Canvas, route: Route, link: MapLink, frame: Frame): void {
    const problem = isProblem(link);
    const color = link.tone === "contradicts" ? this.palette.contradicts : link.tone === "look_into" ? this.palette.lookInto : this.palette.link;
    this.stroke.setColor(this.color(color));
    this.stroke.setAlphaf(color[3] * (link.tone === "dim" ? 0.35 : 1));
    this.stroke.setStrokeWidth(Math.max(problem ? 2.4 : 1.8, (problem ? 1.6 : 1.1) / frame.camera.scale));
    canvas.drawPath(this.pathOf(route), this.stroke);
  }

  private drawLabel(canvas: Canvas, route: Route, link: MapLink, far: boolean, frame: Frame): void {
    const box = route.label;
    if (!box || (far && link.no === undefined)) return;
    if (far) {
      // The number has to stay readable, so it stops shrinking with the map.
      const scale = Math.max(frame.camera.scale, 0.8) * frame.density;
      const pin = this.sprites.get(`pin ${link.id}`, `${link.no} ${pinKind(link)}`, PIN, PIN, scale, (pen) =>
        drawBadge(pen, link.no!, pinKind(link), PIN / 2, PIN / 2, PIN, this.palette, this.family));
      const at = this.place({ x: box.x + box.w / 2, y: box.y + box.h / 2 }, frame);
      const half = (PIN * scale) / 2;
      if (pin) this.drawSprite(canvas, { sprite: pin, at: { x: Math.round(at.x - half), y: Math.round(at.y - half) }, stretch: scale / pin.scale }, frame);
      return;
    }
    const scale = frame.camera.scale * frame.density;
    const at = this.place(box, frame);
    this.fill.setColor(this.color(this.palette.bg));
    const radius = (LABEL_HEIGHT / 2) * scale;
    canvas.drawRRect(this.ck.RRectXY(this.ck.XYWHRect(at.x, at.y, box.w * scale, box.h * scale), radius, radius), this.fill);
    const text = this.sprites.get(`label ${link.id}`, `${link.label}|${link.no}|${link.tone}|${route.labelShape}`, box.w, box.h, scale, (pen) => {
      const shape = labelShapes(pen, link, this.family)[route.labelShape];
      if (shape) drawLinkLabel(pen, link, shape, this.palette, this.family);
    });
    if (text) this.drawSprite(canvas, { sprite: text, at, stretch: scale / text.scale }, frame);
  }

  /** The images that make up a card, back to front. */
  private cardImages(node: MapNode, far: boolean, frame: Frame): Placed[] {
    const images: Placed[] = [];
    const scale = frame.camera.scale * frame.density;
    const at = this.place(node, frame);
    const lifted = frame.dragging === node.id;
    const ring = node.look === "active" || frame.connecting?.over === node.id;
    const body: CardBody = {
      dim: node.look === "dim",
      shadow: lifted ? "lifted" : node.look === "dim" || node.look === "removed" ? "none" : "soft",
      edge: ring ? "ring" : lifted || frame.hover === node.id ? "bright" : "plain",
    };
    const grid = cardGrid(scale, frame.density);
    const kind = `body ${body.dim} ${body.shadow} ${body.edge}`;
    // Stretching is slow in memory, and with only a few kinds of card it is quicker to make this image anew.
    const back = this.sprites.get(kind, "", grid.w + grid.room * 2, grid.h + grid.room * 2, scale,
      (pen) => drawCardBody(pen, body, grid, this.palette), !frame.atlas);
    if (back) {
      const stretch = scale / back.scale, room = Math.round(SHADOW_ROOM * back.scale) * stretch;
      images.push({ sprite: back, at: { x: at.x - room, y: at.y - room }, stretch });
    }

    const badge = node.badge ? `${node.badge.no} ${node.badge.kind}` : "";
    const content = this.sprites.get(`card ${node.id}`, JSON.stringify([node.name, node.meta, node.icon, node.look, node.removed, badge, far]),
      CARD.w, CARD.h, scale, (pen) => drawCardContent(pen, node, far, this.palette, this.family));
    if (content) images.push({ sprite: content, at, stretch: scale / content.scale });
    return images;
  }

  private drawConnecting(canvas: Canvas, curve: Curve, frame: Frame): void {
    const path = this.makePath(curve);
    const { camera, density } = frame;
    canvas.save();
    canvas.translate(camera.x * density, camera.y * density);
    canvas.scale(camera.scale * density, camera.scale * density);
    this.stroke.setColor(this.color(this.palette.text));
    this.stroke.setStrokeWidth(2 / Math.min(1, camera.scale));
    canvas.drawPath(path, this.stroke);
    canvas.restore();
    path.delete();
  }

  private drawHandles(canvas: Canvas, node: MapNode, frame: Frame): void {
    for (const side of SIDES) {
      const at = this.place(edgePoint(node, side), frame);
      const on = frame.hoverHandle === side;
      const small = Math.min(1, (CARD.h * frame.camera.scale) / (HANDLE_RADIUS * 4));
      const radius = HANDLE_RADIUS * (on ? 1.4 : 1) * Math.max(0.5, small) * frame.density;
      this.fill.setColor(this.color(on ? this.palette.text : this.palette.cardTop));
      canvas.drawCircle(at.x, at.y, radius, this.fill);
      this.stroke.setColor(this.color(on ? this.palette.bg : this.palette.link));
      this.stroke.setStrokeWidth(1.5 * frame.density);
      canvas.drawCircle(at.x, at.y, radius, this.stroke);
    }
  }

  private drawSprite(canvas: Canvas, { sprite, at, stretch }: Placed, frame: Frame): void {
    const { FilterMode, MipmapMode } = this.ck;
    // At rest the image has exactly the pixels it covers. Copying them as they are keeps text crisp and is much faster.
    if (frame.snap && stretch === 1) {
      canvas.drawImageOptions(sprite.image, at.x, at.y, FilterMode.Nearest, MipmapMode.None, this.picture);
    } else {
      canvas.drawImageRectOptions(sprite.image, this.ck.XYWHRect(0, 0, sprite.width, sprite.height), this.ck.XYWHRect(at.x, at.y, sprite.width * stretch, sprite.height * stretch),
        frame.atlas ? FilterMode.Linear : FilterMode.Nearest, MipmapMode.None, this.picture);
    }
  }

  private pathOf(route: Route): Path {
    const known = this.paths.get(route.id);
    if (known?.route === route) return known.path;
    known?.path.delete();
    const path = this.makePath(route.curve);
    this.paths.set(route.id, { route, path });
    return path;
  }

  private makePath({ a, b, c, d }: Curve): Path {
    const angle = Math.atan2(d.y - c.y, d.x - c.x);
    const wing = (turn: number) => [d.x - Math.cos(angle + turn) * 8, d.y - Math.sin(angle + turn) * 8] as const;
    const builder = new this.ck.PathBuilder();
    builder.moveTo(a.x, a.y).cubicTo(b.x, b.y, c.x, c.y, d.x, d.y).moveTo(...wing(0.7)).lineTo(d.x, d.y).lineTo(...wing(-0.7));
    return builder.detachAndDelete();
  }

  private forgetPaths(routes: ReadonlyMap<Id, Route>): void {
    if (this.paths.size <= routes.size) return;
    for (const [id, { path }] of this.paths) {
      if (routes.has(id)) continue;
      path.delete();
      this.paths.delete(id);
    }
  }

  private linear() {
    return { filter: this.ck.FilterMode.Linear, mipmap: this.ck.MipmapMode.None };
  }

  private color(rgba: Rgba): Float32Array {
    return this.ck.Color4f(...rgba);
  }
}
