import type { MapTheme } from "../../shared/protocol";

/** Red, green, blue and alpha, each 0 to 1. */
export type Rgba = [number, number, number, number];

export interface Palette {
  dark: boolean;
  bg: Rgba;
  dot: Rgba;
  link: Rgba;
  text: Rgba;
  contradicts: Rgba;
  lookInto: Rgba;
  /** Cards are lit from above: a little lighter at the top edge than at the bottom. */
  cardTop: Rgba;
  cardBottom: Rgba;
  cardDim: Rgba;
  edgeTop: Rgba;
  edgeBottom: Rgba;
  edgeHover: Rgba;
  edgeRing: Rgba;
  theme: MapTheme;
}

const WHITE: Rgba = [1, 1, 1, 1], BLACK: Rgba = [0, 0, 0, 1];

export function makePalette(theme: MapTheme): Palette {
  const bg = parseColor(theme.bg), card = parseColor(theme.card), hairline = parseColor(theme.hairline), text = parseColor(theme.text);
  const dark = luminance(bg) < 0.5;
  return {
    dark, bg, theme, text,
    dot: parseColor(theme.dot),
    link: parseColor(theme.link),
    contradicts: parseColor(theme.contradicts),
    lookInto: parseColor(theme.lookInto),
    cardTop: dark ? mix(card, WHITE, 0.045) : card,
    cardBottom: dark ? mix(card, BLACK, 0.06) : mix(card, bg, 0.3),
    cardDim: mix(card, bg, 0.5),
    edgeTop: fade(hairline, dark ? 1.7 : 0.8),
    edgeBottom: fade(hairline, dark ? 0.8 : 1.3),
    edgeHover: fade(text, 0.34),
    edgeRing: fade(text, 0.78),
  };
}

/** Hex and rgb()/rgba(), which is everything the panel's tokens and a computed style can hold. */
export function parseColor(css: string): Rgba {
  const hex = /^#([0-9a-f]{3,8})$/i.exec(css.trim())?.[1];
  if (hex && hex.length !== 5 && hex.length !== 7) {
    const full = hex.length <= 4 ? hex.replace(/./g, "$&$&") : hex;
    const part = (i: number) => parseInt(full.slice(i, i + 2), 16) / 255;
    return [part(0), part(2), part(4), full.length === 8 ? part(6) : 1];
  }
  const parts = /^rgba?\(([^)]+)\)$/i.exec(css.trim())?.[1]?.split(/[\s,/]+/).filter(Boolean);
  if (parts && parts.length >= 3) {
    const value = (part: string | undefined, whole: number) =>
      part === undefined ? 1 : part.endsWith("%") ? parseFloat(part) / 100 : parseFloat(part) / whole;
    return [value(parts[0], 255), value(parts[1], 255), value(parts[2], 255), value(parts[3], 1)];
  }
  throw new Error(`The map cannot read the colour "${css}". Use a hex or rgb() colour.`);
}

export function cssColor([r, g, b, a]: Rgba): string {
  return `rgba(${r * 255}, ${g * 255}, ${b * 255}, ${a})`;
}

export function mix(a: Rgba, b: Rgba, amount: number): Rgba {
  return [0, 1, 2, 3].map((i) => a[i]! + (b[i]! - a[i]!) * amount) as Rgba;
}

export function fade(color: Rgba, by: number): Rgba {
  return [color[0], color[1], color[2], Math.min(1, color[3] * by)];
}

function luminance([r, g, b]: Rgba): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
