import type { MapScene } from "../../shared/protocol";
import { iconPath } from "../icons";
import { CARD } from "./geometry";
import { LABEL_HEIGHT, type LabelSize } from "./routing";
import { cssColor, type Palette } from "./palette";

// Everything here is drawn with a 2D canvas in map units. See sprites.ts for why.

export type MapNode = MapScene["nodes"][number];
export type MapLink = MapScene["links"][number];
type Pen = CanvasRenderingContext2D;
type BadgeKind = NonNullable<MapNode["badge"]>["kind"];

export const PIN = 22;
const LABEL_FONT = 13, LABEL_PADDING = 9, PIN_GAP = 6, MAX_LABEL = 170, LINE = 16;
/** Widths to squeeze a label into when even two full lines do not fit between two cards. */
const TIGHT_LABELS = [104, 64];
const NEAR = { icon: 20, iconX: 18, textX: 52, name: 16, badge: 24, right: 14 };
/** From far away only the name and the problem number are worth showing, so both grow. */
const FAR = { icon: 30, iconX: 16, textX: 58, name: 27, badge: 38, right: 12 };

/** What a card looks like behind its text. Cards that look alike share one image. */
export interface CardBody { dim: boolean; shadow: "none" | "soft" | "lifted"; edge: "plain" | "bright" | "ring" }

/** Room around a card for its shadow. */
export const SHADOW_ROOM = 44;

/** Sizes in map units that come out as whole device pixels, because an edge between two pixels looks blurred. */
export interface CardGrid { room: number; w: number; h: number; /** Width of a thin line. */ line: number }

export function cardGrid(scale: number, density: number): CardGrid {
  const whole = (size: number) => Math.round(size * scale) / scale;
  return { room: whole(SHADOW_ROOM), w: whole(CARD.w), h: whole(CARD.h), line: Math.max(1, Math.round(density)) / scale };
}

/** The card itself, lit from above, with its shadow on the map. */
export function drawCardBody(pen: Pen, body: CardBody, { room, w, h, line }: CardGrid, palette: Palette): void {
  if (body.shadow !== "none") drawShadow(pen, body.shadow === "lifted", palette.dark, room);
  pen.translate(room, room);
  const outline = (inset: number) => {
    pen.beginPath();
    pen.roundRect(inset, inset, w - inset * 2, h - inset * 2, CARD.radius - inset);
  };
  const topDown = (from: string, to: string) => {
    const gradient = pen.createLinearGradient(0, 0, 0, h);
    gradient.addColorStop(0, from);
    gradient.addColorStop(1, to);
    return gradient;
  };
  outline(0);
  pen.fillStyle = body.dim ? cssColor(palette.cardDim) : topDown(cssColor(palette.cardTop), cssColor(palette.cardBottom));
  pen.fill();

  const ring = body.edge === "ring";
  outline(ring ? 0 : line / 2);
  pen.lineWidth = ring ? line * 2 : line;
  pen.strokeStyle = ring ? cssColor(palette.edgeRing) : body.edge === "bright" ? cssColor(palette.edgeHover)
    : topDown(cssColor(palette.edgeTop), cssColor(palette.edgeBottom));
  pen.stroke();
}

/** One wide soft shadow for height and one tight one where the card meets the map. */
function drawShadow(pen: Pen, lifted: boolean, dark: boolean, room: number): void {
  const layers: [blur: number, down: number, alpha: number][] = lifted
    ? [[38, 16, dark ? 0.6 : 0.2], [8, 3, dark ? 0.4 : 0.1]]
    : [[26, 9, dark ? 0.5 : 0.09], [4, 1.5, dark ? 0.45 : 0.07]];
  // Canvas shadows ignore the current scale, so it is applied by hand.
  const scale = pen.getTransform().a;
  pen.save();
  for (const [blur, down, alpha] of layers) {
    pen.shadowColor = dark ? `rgba(0, 0, 0, ${alpha})` : `rgba(24, 24, 48, ${alpha})`;
    pen.shadowBlur = blur * scale;
    // The shape itself is drawn out of sight; only its shadow lands on the image.
    pen.shadowOffsetX = 2000 * scale;
    pen.shadowOffsetY = down * scale;
    pen.beginPath();
    pen.roundRect(room - 2000, room, CARD.w, CARD.h, CARD.radius);
    pen.fill();
  }
  pen.restore();
}

/** Icon, name, small text and badge. */
export function drawCardContent(pen: Pen, node: MapNode, far: boolean, palette: Palette, family: string): void {
  const { theme } = palette;
  const quiet = node.look === "on_hold" || node.look === "removed" || node.look === "dim";
  if (node.look === "dim") pen.globalAlpha = 0.86;
  const size = far ? FAR : NEAR;
  const middle = CARD.h / 2;

  const icon = node.look === "on_hold" ? "pause" : node.look === "removed" ? "ban" : node.icon;
  drawIcon(pen, icon, size.iconX, middle - size.icon / 2, size.icon, quiet ? theme.textMuted : theme.text);

  const badgeRoom = node.badge ? size.badge + 10 : 0;
  const room = CARD.w - size.textX - size.right - badgeRoom;
  pen.textBaseline = "alphabetic";
  pen.font = `600 ${size.name}px ${family}`;
  pen.fillStyle = quiet ? theme.textMuted : theme.text;
  const name = shorten(pen, node.name, room);
  const nameY = far ? middle + size.name * 0.35 : 28;
  pen.fillText(name, size.textX, nameY);
  if (node.look === "removed" || node.removed) {
    pen.fillRect(size.textX - 1, nameY - size.name * 0.32, pen.measureText(name).width + 2, size.name / 11);
  }
  if (!far) {
    pen.font = `400 13px ${family}`;
    pen.fillStyle = theme.textMuted;
    pen.fillText(shorten(pen, node.meta, room), size.textX, 47);
  }
  if (node.badge) drawBadge(pen, node.badge.no, node.badge.kind, CARD.w - size.right - size.badge / 2, middle, size.badge, palette, family);
}

/** One way to write a link's label. Without lines it is only the problem's number. */
export interface LabelShape extends LabelSize { lines: string[] }

/** Ways to write the label, best first. Later ones are narrower, for links with little room between their cards. */
export function labelShapes(pen: Pen, link: MapLink, family: string): LabelShape[] {
  const pin: LabelShape[] = link.no === undefined ? [] : [{ w: PIN, h: LABEL_HEIGHT, lines: [] }];
  if (!link.label) return pin;
  pen.font = labelFont(link, family);
  const around = textStart(link) + LABEL_PADDING;
  const width = (lines: string[]) => Math.max(...lines.map((line) => pen.measureText(line).width));
  const shape = (lines: string[], cut = false): LabelShape =>
    ({ lines, cut, w: Math.ceil(width(lines) + around), h: LABEL_HEIGHT + LINE * (lines.length - 1) });

  const shapes = [shape([shorten(pen, link.label, MAX_LABEL)])];
  const add = (next: LabelShape) => { if (next.w < shapes.at(-1)!.w) shapes.push(next); };
  const words = link.label.trim().split(/\s+/);
  if (words.length > 1) {
    const splits = words.slice(1).map((_, i) => [words.slice(0, i + 1).join(" "), words.slice(i + 1).join(" ")]);
    const even = splits.reduce((best, lines) => (width(lines) < width(best) ? lines : best));
    add(shape(even.map((line) => shorten(pen, line, MAX_LABEL))));
  }
  for (const most of TIGHT_LABELS) {
    const room = most - around;
    if (room > 30) add(shape(squeeze(pen, words, room), true));
  }
  for (const last of pin) add({ ...last, cut: true });
  return shapes;
}

/** Two lines of at most `room`, with the rest cut off. */
function squeeze(pen: Pen, words: string[], room: number): string[] {
  let first = 1;
  while (first < words.length && pen.measureText(words.slice(0, first + 1).join(" ")).width <= room) first++;
  const start = words.slice(0, first).join(" "), rest = words.slice(first).join(" ");
  // A first word that is cut already says there is more.
  return !rest || pen.measureText(start).width > room ? [shorten(pen, start, room)] : [start, shorten(pen, rest, room)];
}

export function drawLinkLabel(pen: Pen, link: MapLink, shape: LabelShape, palette: Palette, family: string): void {
  const { theme } = palette;
  const start = textStart(link);
  if (link.no !== undefined) drawBadge(pen, link.no, pinKind(link), (shape.lines.length > 0 ? 2 : 0) + PIN / 2, shape.h / 2, PIN, palette, family);
  if (link.tone === "dim") pen.globalAlpha = 0.86;
  pen.font = labelFont(link, family);
  pen.fillStyle = isProblem(link) ? theme.text : theme.textMuted;
  pen.textBaseline = "alphabetic";
  const width = shape.w - start - LABEL_PADDING;
  shape.lines.forEach((line, i) => {
    // Next to a number the lines start together. Without one they are centred on the link.
    const x = link.no === undefined ? start + (width - pen.measureText(line).width) / 2 : start;
    pen.fillText(line, x, LABEL_HEIGHT / 2 + LINE * i + LABEL_FONT * 0.35);
  });
}

/** Where the words begin: after the number if there is one. */
function textStart(link: MapLink): number {
  return link.no === undefined ? LABEL_PADDING : 2 + PIN + PIN_GAP;
}

/** The mark for a problem: its shape says which kind it is, not only its colour. */
export function drawBadge(
  pen: Pen, no: number, kind: BadgeKind, x: number, y: number, size: number, { theme }: Palette, family: string,
): void {
  pen.beginPath();
  if (kind === "contradicts") pen.arc(x, y, size / 2, 0, Math.PI * 2);
  else pen.roundRect(x - size / 2, y - size / 2, size, size, size * 0.29);
  pen.fillStyle = kind === "contradicts" ? theme.contradicts : theme.lookInto;
  pen.fill();
  const text = String(no);
  const font = size * (text.length > 2 ? 0.44 : 0.56);
  pen.font = `700 ${font}px ${family}`;
  pen.fillStyle = kind === "contradicts" ? theme.onContradicts : theme.onLookInto;
  pen.textAlign = "center";
  pen.textBaseline = "alphabetic";
  pen.fillText(text, x, y + font * 0.36);
  pen.textAlign = "start";
}

export function isProblem(link: MapLink): boolean {
  return link.tone === "contradicts" || link.tone === "look_into";
}

export function pinKind(link: MapLink): BadgeKind {
  return link.tone === "look_into" ? "look_into" : "contradicts";
}

function labelFont(link: MapLink, family: string): string {
  return `${isProblem(link) ? 600 : 500} ${LABEL_FONT}px ${family}`;
}

function drawIcon(pen: Pen, name: string, x: number, y: number, size: number, color: string): void {
  pen.save();
  pen.translate(x, y);
  pen.scale(size / 24, size / 24);
  pen.lineWidth = 2;
  pen.lineCap = pen.lineJoin = "round";
  pen.strokeStyle = color;
  pen.stroke(new Path2D(iconPath(name)));
  pen.restore();
}

function shorten(pen: Pen, text: string, room: number): string {
  if (pen.measureText(text).width <= room) return text;
  const letters = Array.from(text);
  let low = 0, high = letters.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (pen.measureText(letters.slice(0, middle).join("").trimEnd() + "…").width <= room) low = middle;
    else high = middle - 1;
  }
  return letters.slice(0, low).join("").trimEnd() + "…";
}
