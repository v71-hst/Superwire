import { describe, expect, it } from "vitest";
import { importDocument } from "../src/core/importDocument";
import { formatWriting, parseWriting, plainWriting, simplify, tidyWriting, type Block, type LeftOut, type Span } from "../src/core/writing";

describe("writing", () => {
  it("reads paragraphs, sub-headings, lists and styles", () => {
    expect(parseWriting("Pets **walk** and *shine*.\nThey follow you.\n\n### Rare ones\n- Gold\n    - Shiny\n- Secret\n\n1. Hatch\n2. Merge")).toEqual([
      { kind: "text", spans: [{ text: "Pets " }, { text: "walk", bold: true }, { text: " and " }, { text: "shine", italic: true }, { text: ". They follow you." }] },
      { kind: "heading", spans: [{ text: "Rare ones" }] },
      { kind: "bullet", spans: [{ text: "Gold" }] }, { kind: "bullet", depth: 1, spans: [{ text: "Shiny" }] }, { kind: "bullet", spans: [{ text: "Secret" }] },
      { kind: "number", spans: [{ text: "Hatch" }] }, { kind: "number", spans: [{ text: "Merge" }] },
    ]);
  });

  it.each([
    "2 * 3 * 4", "# not a heading", "- not a list", "3. not a number", "gold_pet_name", "_start and end_", "a \\ b \\* c", "**", "* ", "> quoted", "| a | b |", "ends with \\",
    "line one\nline two", "line one\n- still text", "5) five", "\u2022 dot", "<b>tag</b>", "a*b*c", "snake_ case", "###", "x\\\ny",
  ])("keeps %j as the words they are", (words) => {
    const blocks: Block[] = [{ kind: "text", spans: [{ text: words.trim() }] }];
    expect(parseWriting(formatWriting(blocks))).toEqual(blocks);
  });

  it("gives back the same blocks after saving and reading, whatever is in them", () => {
    let seed = 7;
    const next = (n: number): number => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    const bits = ["pets", " ", "*", "_", "a", ".", "\\", "**", "#", "1.", "- ", "\n", "!", "(", "é", "`", ">"];
    const same = (a: Span, b: Span): boolean => !a.bold === !b.bold && !a.italic === !b.italic;
    for (let round = 0; round < 4000; round++) {
      const blocks: Block[] = [];
      for (let b = next(4); b >= 0; b--) {
        const spans: Span[] = [];
        for (let s = next(4); s >= 0; s--) {
          const text = Array.from({ length: next(4) + 1 }, () => bits[next(bits.length)]).join("").replace(/[^\S\n]+/g, " ").replace(/ ?\n[ \n]*/g, "\n");
          const span: Span = { text, ...(next(3) === 0 ? { bold: true } : {}), ...(next(3) === 0 ? { italic: true } : {}) };
          // Spaces at the edge of a style cannot be told apart from spaces beside it.
          if (span.bold || span.italic) span.text = span.text.trim() || "w";
          const last = spans.at(-1);
          if (last && same(last, span)) continue;
          if (last && /\s$/.test(last.text)) span.text = span.text.trimStart() || "w";
          spans.push(span);
        }
        spans[0]!.text = spans[0]!.text.trimStart() || "w";
        spans.at(-1)!.text = spans.at(-1)!.text.trimEnd() || "w";
        blocks.push({ kind: (["text", "heading", "bullet", "number"] as const)[next(4)]!, spans });
      }
      const headings = blocks.map((block) => (block.kind === "heading" ? { ...block, spans: block.spans.map((span) => ({ ...span, text: span.text.replaceAll("\n", " ") })) } : block));
      const text = formatWriting(headings);
      expect({ text, blocks: parseWriting(text) }).toEqual({ text, blocks: headings });
      expect(formatWriting(parseWriting(text))).toBe(text);
    }
  });

  it("gives plain words for searching", () => {
    expect(plainWriting("Pets **walk**.\n\n- Gold\n    - Shiny")).toBe("Pets walk.\n\u2022 Gold\n  \u2022 Shiny");
  });
});

describe("text from elsewhere", () => {
  it("counts pictures and tables and keeps the words", () => {
    const left: LeftOut = { pictures: 0, tables: 0 };
    const text = simplify("See [the wiki](https://x.test/a_(b)).\n\n![a pet](pet.png)\n![][image1]\n\n| Pet | Chance |\n| --- | :-: |\n| Cat | 60% |\n| Gold cat | |\n\nAfter\n\n[image1]: <data:image/png;base64,AAAA>", left);
    expect(left).toEqual({ pictures: 2, tables: 1 });
    expect(plainWriting(text)).toBe("See the wiki.\n\u2022 Pet: Cat, Chance: 60%\n\u2022 Pet: Gold cat\nAfter");
  });

  it("puts an agent's Markdown in the form SuperWire saves, once and for all", () => {
    const tidy = tidyWriting("## Rare\n> They __shine__.\n\n* one\n* two\n\n---\n`code` &amp; more<br>end");
    expect(tidy).toBe("### Rare\n\nThey **shine**.\n\n- one\n- two\n\ncode & more\\\nend");
    expect(tidyWriting(tidy)).toBe(tidy);
  });

  it("keeps what is typed in a code block as words", () => {
    expect(plainWriting(simplify("```\n# five * two\n- x\n```"))).toBe("# five * two\n- x");
  });
});

describe("importing a file", () => {
  it("splits a Markdown file at its headings and takes the game's name from the big one", () => {
    expect(importDocument("# **Tidebreak**\n\nHatch pets.\n\n## **1\\. Pets**\n\nThey follow you.\n\n### Rare\n\nGold.\n\n## Eggs\n", true)).toEqual({
      title: "Tidebreak", pictures: 0, tables: 0,
      sections: [{ title: "The idea", text: "Hatch pets." }, { title: "1. Pets", text: "They follow you.\n\n### Rare\n\nGold." }, { title: "Eggs", text: "" }],
    });
  });

  it("splits at the biggest headings when several share a level", () => {
    const { title, sections } = importDocument("# Pets\nA\n## Rare\nB\n# Eggs\nC", true);
    expect(title).toBeUndefined();
    expect(sections).toEqual([{ title: "Pets", text: "A\n\n### Rare\n\nB" }, { title: "Eggs", text: "C" }]);
  });

  it("reads underlined headings", () => {
    expect(importDocument("Pets\n====\nA\n\nEggs\n====\nB", true).sections).toEqual([{ title: "Pets", text: "A" }, { title: "Eggs", text: "B" }]);
    expect(importDocument("Game\n====\n\nPets\n----\nA\n\nEggs\n----\nB", true)).toMatchObject({ title: "Game", sections: [{ title: "Pets", text: "A" }, { title: "Eggs", text: "B" }] });
  });

  it("keeps the lines of a text file apart, and one page as one section", () => {
    const { sections } = importDocument("\uFEFFHatch pets.\r\nTrade them.\r\n\r\n- fast\r\n- fun\r\n", false);
    expect(sections).toEqual([{ title: "The idea", text: "Hatch pets.\\\nTrade them.\n\n- fast\n- fun" }]);
    expect(plainWriting(sections[0]!.text)).toBe("Hatch pets.\nTrade them.\n\u2022 fast\n\u2022 fun");
  });

  it("finds nothing in an empty file", () => {
    expect(importDocument(" \n\n", true).sections).toEqual([]);
  });
});
