// The writing in the game document: a small part of Markdown, read and written in one place. Pure, so the panel, the
// importer and the agents' side all see the same words the same way.

export interface Span { text: string; bold?: true; italic?: true }
export interface Block {
  kind: "text" | "heading" | "bullet" | "number";
  spans: Span[];
  /** How far a list item is moved in, from 0 to 3. */
  depth?: number;
}

const DEEPEST = 3;
const HEADING = /^ {0,3}#{1,6}(?:\s+|$)/;
const BULLET = /^(\s*)[-*+\u2022](?:\s+|$)/;
const NUMBER = /^(\s*)\d{1,3}[.)](?:\s+|$)/;

// ---------- Reading ----------

/** Reads writing into blocks. Every text is allowed: what is not a mark is a word. */
export function parseWriting(text: string): Block[] {
  const blocks: Block[] = [];
  /** The block that the next line still belongs to, with its words as they were written. */
  let open: { block: Block; raw: string } | null = null;
  /** How far in each list level started, so any number of spaces works. */
  let levels: number[] = [];

  const close = (): void => {
    if (open) {
      open.block.spans = parseSpans(open.raw);
      if (open.block.spans.length > 0) blocks.push(open.block);
    }
    open = null;
  };
  const item = (kind: "bullet" | "number", indent: number, raw: string): void => {
    close();
    while (levels.length > 0 && indent < levels.at(-1)!) levels.pop();
    if (levels.length === 0 || indent > levels.at(-1)! + 1) levels.push(indent);
    const depth = Math.min(levels.length - 1, DEEPEST);
    open = { block: { kind, spans: [], ...(depth > 0 ? { depth } : {}) }, raw };
  };

  for (const line of text.replace(/\r\n?/g, "\n").replaceAll("\t", "    ").split("\n")) {
    const current = open as { block: Block; raw: string } | null;
    const goesOn = current !== null && /(^|[^\\])(\\\\)*\\$/.test(current.raw);
    if (goesOn) current.raw += `\n${line.trimStart()}`;
    else if (line.trim() === "") close();
    else if (HEADING.test(line)) {
      close();
      levels = [];
      open = { block: { kind: "heading", spans: [] }, raw: line.replace(HEADING, "").replace(/\s+#+\s*$/, "") };
      close();
    } else {
      const bullet = BULLET.exec(line), number = bullet ? null : NUMBER.exec(line);
      const found = bullet ?? number;
      if (found) item(bullet ? "bullet" : "number", found[1]!.length, line.slice(found[0].length));
      else if (current) current.raw += ` ${line.trim()}`;
      else {
        levels = [];
        open = { block: { kind: "text", spans: [] }, raw: line.trim() };
      }
    }
  }
  close();
  return blocks;
}

interface Piece { text: string; bold: boolean; italic: boolean; run?: { sign: string; left: number; full: number; opens: boolean; closes: boolean } }

/** Bold and italic, nested in any order. A star or line that belongs to no pair is only a character. */
export function parseSpans(raw: string): Span[] {
  const pieces: Piece[] = [];
  let words = "";
  const flush = (): void => {
    if (words) pieces.push({ text: words, bold: false, italic: false });
    words = "";
  };
  for (let i = 0; i < raw.length; i++) {
    const sign = raw[i]!;
    if (sign === "\\" && i + 1 < raw.length && /[\n!-/:-@[-`{-~\u2022]/.test(raw[i + 1]!)) {
      words += raw[++i];
    } else if (sign === "*" || sign === "_") {
      let end = i;
      while (raw[end] === sign) end++;
      const before = raw[i - 1] ?? " ", after = raw[end] ?? " ", full = end - i;
      const wordBefore = /[\p{L}\p{N}]/u.test(before), wordAfter = /[\p{L}\p{N}]/u.test(after);
      const opens = /\S/.test(after) && !(sign === "_" && wordBefore), closes = /\S/.test(before) && !(sign === "_" && wordAfter);
      if (opens || closes) {
        flush();
        pieces.push({ text: "", bold: false, italic: false, run: { sign, left: full, full, opens, closes } });
      } else words += raw.slice(i, end);
      i = end - 1;
    } else words += sign;
  }
  flush();

  for (let i = 0; i < pieces.length; i++) {
    const closer = pieces[i]!.run;
    while (closer?.closes && closer.left > 0) {
      let at = i - 1;
      while (at >= 0 && !pairs(pieces[at]!.run, closer)) at--;
      if (at < 0) break;
      const opener = pieces[at]!.run!;
      const strong = opener.left >= 2 && closer.left >= 2;
      for (const piece of pieces.slice(at + 1, i)) {
        if (strong) piece.bold = true;
        else piece.italic = true;
        // Whatever was opened in between can no longer end.
        if (piece.run) piece.run.opens = piece.run.closes = false;
      }
      opener.left -= strong ? 2 : 1;
      closer.left -= strong ? 2 : 1;
    }
  }
  return joined(pieces.map(({ text, bold, italic, run }) => ({ text: run ? run.sign.repeat(run.left) : text, ...(bold ? { bold } : {}), ...(italic ? { italic } : {}) })));
}

function pairs(opener: Piece["run"], closer: NonNullable<Piece["run"]>): boolean {
  if (!opener?.opens || opener.left === 0 || opener.sign !== closer.sign) return false;
  // Markdown's own rule, which tells "**a *b***" from "**a** *b*".
  const both = opener.closes || closer.opens;
  return !both || (opener.full + closer.full) % 3 !== 0 || (opener.full % 3 === 0 && closer.full % 3 === 0);
}

/** Puts neighbours that look the same together, and drops the empty ends of a line. */
function joined(spans: Span[]): Span[] {
  const all: Span[] = [];
  for (const span of spans) {
    if (span.text === "") continue;
    const last = all.at(-1);
    if (last && !last.bold === !span.bold && !last.italic === !span.italic) last.text += span.text;
    else all.push({ ...span });
  }
  while (all[0] && (all[0].text = all[0].text.trimStart()) === "") all.shift();
  while (all.at(-1) && (all.at(-1)!.text = all.at(-1)!.text.trimEnd()) === "") all.pop();
  return all;
}

// ---------- Writing ----------

/** Blocks as text again. Reading the result gives the same blocks. */
export function formatWriting(blocks: Block[]): string {
  let text = "", last: Block | null = null, deepest = -1;
  for (const block of blocks) {
    const words = formatSpans(block.spans);
    if (!words) continue;
    const isItem = block.kind === "bullet" || block.kind === "number";
    const inList = isItem && (last?.kind === "bullet" || last?.kind === "number");
    // A list cannot jump two levels at once, because the level between would be lost.
    deepest = isItem ? Math.min(block.depth ?? 0, inList ? deepest + 1 : 0) : -1;
    const before = block.kind === "heading" ? "### " : block.kind === "bullet" ? "- " : block.kind === "number" ? "1. " : "";
    text += `${last ? (inList ? "\n" : "\n\n") : ""}${"    ".repeat(Math.max(0, deepest))}${before}${words}`;
    last = block;
  }
  return text;
}

function formatSpans(spans: Span[]): string {
  const clean = joined(spans.map((span) => ({ ...span, text: span.text.replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n") })));
  let out = "";
  for (const span of clean) {
    // Spaces at the edge of bold words go outside, where Markdown wants them.
    const [, before = "", words = "", after = ""] = /^(\s*)([\s\S]*?)(\s*)$/.exec(span.text) ?? [];
    const signs = words === "" ? "" : `${span.bold ? "**" : ""}${span.italic ? "*" : ""}`;
    out += escape(before) + signs + escape(words) + [...signs].reverse().join("") + escape(after);
  }
  // At the start of a line these would make a list, a heading or something an importer reads as one.
  return out.replace(/^(#{1,6}(?=\s|$)|[-+\u2022](?=\s|$)|[>|])/, "\\$1").replace(/^(\d{1,3})([.)])(?=\s|$)/, "$1\\$2");
}

const escape = (text: string): string => text.replace(/[\\*\n]|_+/g, (signs, at: number) => {
  const wordAt = (i: number): boolean => /[\p{L}\p{N}]/u.test(text[i] ?? " ");
  // A line inside a word, as in "gold_pet", means nothing in Markdown.
  return signs[0] === "_" && wordAt(at - 1) && wordAt(at + signs.length) ? signs : signs.replace(/[^]/g, "\\$&");
});

// ---------- Plain words ----------

export const blockText = (block: Block): string => block.spans.map((span) => span.text).join("");

/** The words alone, one block to a line. For searching, comparing and short previews. */
export function plainWriting(text: string): string {
  return parseWriting(text).map((block) => `${"  ".repeat(block.depth ?? 0)}${block.kind === "bullet" || block.kind === "number" ? "\u2022 " : ""}${blockText(block)}`).join("\n");
}

// ---------- From elsewhere ----------

/** What was in a text that the document cannot hold, so the person can be told. */
export interface LeftOut { pictures: number; tables: number }

/** Markdown from a file or an agent, without the parts the document cannot show. */
export function simplify(markdown: string, left: LeftOut = { pictures: 0, tables: 0 }): string {
  const text = markdown.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?-->/g, "")
    // Google Docs keeps its pictures at the end of the file, as one very long line each.
    .replace(/^ {0,3}\[[^\]\n]+\]:\s*\S.*$/gm, "");
  const lines: string[] = [];
  let fence: string | null = null, header: string[] | null = null;
  const all = text.split("\n");
  for (const [i, line] of all.entries()) {
    const mark = /^\s*(```|~~~)/.exec(line)?.[1];
    if (mark && (fence === null || fence === mark)) {
      fence = fence === null ? mark : null;
      lines.push("");
      continue;
    }
    if (fence !== null) {
      // The words count, and each line stays its own.
      lines.push(formatSpans([{ text: line }]), "");
      continue;
    }
    const cells = tableCells(line);
    if (cells && header) {
      if (isDivider(cells)) continue;
      lines.push(`- ${cells.map((cell, n) => (header![n] && cell ? `${header![n]}: ${cell}` : cell)).filter(Boolean).join(", ")}`);
      continue;
    }
    if (header) lines.push("");
    header = null;
    const divider = cells && tableCells(all[i + 1] ?? "");
    if (cells && divider && isDivider(divider)) {
      header = cells;
      left.tables++;
      lines.push("");
      continue;
    }
    // A line of = or - under some words makes them a heading. On its own it only divides.
    const under = /^ {0,3}(=+|-{2,})\s*$/.exec(line)?.[1], above = lines.at(-1) ?? "";
    if (under && above.trim() !== "" && !/^\s*([-*+>|#]|\d+[.)])\s/.test(above)) lines[lines.length - 1] = `${under[0] === "=" ? "#" : "##"} ${above.trim()}`;
    else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) lines.push("");
    else lines.push(line.replace(/^(\s*>)+\s?/, "").replace(/^(\s*[-*+]\s+)\[ \]\s+/, "$1").replace(/^(\s*[-*+]\s+)\[[xX]\]\s+(.*)$/, "$1$2 (done)"));
  }
  return lines.join("\n")
    .replace(/!\[[^\]]*\](\([^)]*\)|\[[^\]]*\])/g, () => { left.pictures++; return ""; })
    .replace(/<img\b[^>]*>/gi, () => { left.pictures++; return ""; })
    .replace(/\[([^\]\n]+)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, "$1")
    .replace(/<br\s*\/?>/gi, "\\\n").replace(/<\/?[a-z][a-z0-9-]*(\s[^<>\n]*)?\/?>/gi, "")
    .replace(/(^|[^`])`([^`\n]+)`(?!`)/g, "$1$2").replace(/~~(?=\S)([^~\n]+)~~/g, "$1")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&amp;/g, "&");
}

/** null when the line is not a row of a table. */
function tableCells(line: string): string[] | null {
  if (!/^\s*\|.*\|\s*$/.test(line)) return null;
  return line.trim().slice(1, -1).split(/(?<!\\)\|/).map((cell) => cell.trim());
}
const isDivider = (cells: string[]): boolean => cells.every((cell) => /^:?-+:?$/.test(cell));

/** Writing in the one form SuperWire saves, whoever sent it. */
export const tidyWriting = (text: string): string => formatWriting(parseWriting(simplify(text)));
