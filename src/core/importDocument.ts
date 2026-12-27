// Turns a Markdown or text file the person picked into sections of the game document. Pure: the file is read elsewhere.

import { blockText, formatWriting, parseSpans, parseWriting, simplify, type LeftOut } from "./writing";

export interface ImportedSection { title: string; text: string }
export interface ImportedDocument extends LeftOut {
  sections: ImportedSection[];
  /** The one big heading over everything, which names the game. */
  title?: string;
}

/** What a file without headings, and the words before the first one, are called. */
export const FIRST_TITLE = "The idea";
const LONGEST_TITLE = 120;

export function importDocument(file: string, isMarkdown: boolean): ImportedDocument {
  const left: LeftOut = { pictures: 0, tables: 0 };
  // In a plain text file a new line means a new line. Markdown joins them unless told otherwise.
  const source = isMarkdown ? file : file.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").replace(/([^\n\\])\n(?!\s*(\n|[-*+\u2022]\s|\d{1,3}[.)]\s|#{1,6}\s|$))/g, "$1\\\n");
  const lines = simplify(source, left).split("\n");
  const levels = lines.flatMap((line) => headingLevel(line) ?? []);

  // One big heading above smaller ones is the name of the game, not a section.
  const top = Math.min(...levels), first = lines.findIndex((line) => line.trim() !== "");
  const isTitle = levels.length > 1 && levels.filter((level) => level === top).length === 1 && headingLevel(lines[first] ?? "") === top;
  const title = isTitle ? headingText(lines[first]!) : undefined;
  const body = isTitle ? lines.slice(first + 1) : lines;
  const split = Math.min(...body.flatMap((line) => headingLevel(line) ?? []));

  const sections: { title: string; lines: string[] }[] = [{ title: FIRST_TITLE, lines: [] }];
  for (const line of body) {
    if (headingLevel(line) === split && headingText(line)) sections.push({ title: headingText(line), lines: [] });
    else sections.at(-1)!.lines.push(line);
  }
  const written = sections.map((section) => ({ title: section.title.slice(0, LONGEST_TITLE), text: formatWriting(parseWriting(section.lines.join("\n"))) }));
  return {
    // A heading with nothing under it is still something to write about. The words before the first one may not exist.
    sections: written.filter((section, i) => i > 0 || section.text !== ""),
    ...(title ? { title: title.slice(0, LONGEST_TITLE) } : {}), ...left,
  };
}

const headingLevel = (line: string): number | undefined => /^ {0,3}(#{1,6})(?:\s|$)/.exec(line)?.[1]?.length;

/** A heading's words, without the bold that Google Docs puts around every one. */
const headingText = (line: string): string =>
  blockText({ kind: "heading", spans: parseSpans(line.replace(/^ {0,3}#{1,6}\s*/, "").replace(/\s+#+\s*$/, "")) }).replace(/\s+/g, " ").trim();
