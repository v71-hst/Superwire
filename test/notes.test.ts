import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notesToChanges } from "../src/core/noteChanges";
import { findNotes } from "../src/core/notes";
import type { Note, Plan, Rule, System } from "../src/shared/types";
import { previewFinish } from "../src/webview/screens/notes";

const opened = vi.hoisted(() => [] as string[]);

// Records every way of opening a file that the module could reach, not only the one it uses today.
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    readFile: (...args: Parameters<typeof real.readFile>) => {
      opened.push(String(args[0]));
      return real.readFile(...args);
    },
    open: (...args: Parameters<typeof real.open>) => {
      opened.push(String(args[0]));
      return real.open(...args);
    },
  };
});

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "superwire-notes-"));
  opened.length = 0;
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function put(path: string, content: string | Buffer): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}
const openedPaths = () => opened.map((path) => path.slice(root.length + 1).replaceAll("\\", "/")).sort();
const sources = (notes: Note[]) => [...new Set(notes.map((note) => note.source))].sort();
const found = async () => (await findNotes(root)).map(({ text, line }) => [line, text]);

describe("which files are opened", () => {
  it("never opens anything but .md and .txt", async () => {
    const code = ["src/pets.luau", "main.ts", "a.lua", "data.json", "notes.md.ts", "todo.txt.lua", "md", "txt", "page.mdx", "x.cs"];
    for (const path of code) await put(path, "- secret");
    await put("notes.md", "- pets hatch");
    await put("docs/TODO.TXT", "- trade");

    expect(sources(await findNotes(root))).toEqual(["docs/TODO.TXT", "notes.md"]);
    expect(openedPaths()).toEqual(["docs/TODO.TXT", "notes.md"]);
  });

  it.each([["in a repository", true], ["before there is one", false]])("never opens what Git ignores, %s", async (_when, repo) => {
    if (repo) execFileSync("git", ["init", "--quiet", root]);
    await put(".gitignore", "secrets.txt\n/private/\n*.local.md\n!keep.local.md\n");
    await put("docs/.gitignore", "drafts.md\n");
    for (const path of ["secrets.txt", "deep/secrets.txt", "private/a.md", "x.local.md", "docs/drafts.md"]) await put(path, "- KEY=abc123");
    for (const path of ["notes.md", "keep.local.md", "docs/idées ü.md", "drafts.md"]) await put(path, "- fine");
    expect(sources(await findNotes(root))).toEqual(["docs/idées ü.md", "drafts.md", "keep.local.md", "notes.md"]);
    expect(opened.filter((path) => /secrets|private|x\.local|docs.drafts/.test(path))).toEqual([]);
  });

  it("does not let ignored files use up the limit", async () => {
    await put(".gitignore", "/a/\n");
    await Promise.all(Array.from({ length: 205 }, (_, i) => put(`a/n${i}.md`, "- ignored")));
    await put("b/c/z.md", "- kept");
    expect(sources(await findNotes(root))).toEqual(["b/c/z.md"]);
  });

  it("finds nothing when Git cannot say what is private", async () => {
    await put(".gitignore", "secrets.txt\n");
    await put("secrets.txt", "- KEY=abc123");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubEnv("PATH", "");
    try {
      expect(await findNotes(root)).toEqual([]);
      expect(opened).toEqual([]);
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
      warn.mockRestore();
    }
  });

  it("leaves other repositories inside the game alone", async () => {
    await put("lib/.git", "gitdir: elsewhere");
    await put("lib/ideas.md", "- not ours");
    await put("ideas.md", "- ours");
    expect(sources(await findNotes(root))).toEqual(["ideas.md"]);
  });

  it("does not follow links to other places", async () => {
    await put("game/deep/notes.md", "- real");
    // A junction needs no special rights on Windows.
    await symlink(join(root, "game", "deep"), join(root, "linked"), "junction");
    expect(sources(await findNotes(root))).toEqual(["game/deep/notes.md"]);
  });

  it("does not open a code file through a link named like a note", async (test) => {
    await put("code.lua", "- secret");
    try {
      await symlink(join(root, "code.lua"), join(root, "notes.md"), "file");
    } catch {
      test.skip("this computer does not allow file links");
    }
    expect(await findNotes(root)).toEqual([]);
    expect(opened).toEqual([]);
  });

  it("skips dot folders, dependencies, agent rules and licences", async () => {
    const skipped = [
      "node_modules/x/README.md", "game/node_modules/x/ideas.md", ".git/a.txt", ".superwire/a.md", ".github/a.md", ".hidden.md",
      "Packages/_Index/lib/README.md", "vendor/lib/README.md", "vendor/lib/docs/CHANGELOG.md",
      "CLAUDE.md", "game/claude.md", "CLAUDE.local.md", "AGENTS.md", "docs/Agents.md", "GEMINI.md",
      "LICENSE.txt", "requirements.txt", "CMakeLists.txt",
    ];
    for (const path of skipped) await put(path, "- no");
    for (const path of ["README.md", "vendor/shop-ideas.md", "claude-ideas.md", "agents-of-chaos.md"]) await put(path, "- yes");

    const kept = ["README.md", "agents-of-chaos.md", "claude-ideas.md", "vendor/shop-ideas.md"];
    expect(sources(await findNotes(root))).toEqual(kept);
    expect(openedPaths()).toEqual(kept);
  });

  it("opens files up to 200 KB and nothing larger", async () => {
    const note = "- fits\n";
    await put("fits.md", note + "\n".repeat(200 * 1024 - note.length));
    await put("large.md", note + "\n".repeat(200 * 1024 - note.length + 1));
    expect(sources(await findNotes(root))).toEqual(["fits.md"]);
    expect(openedPaths()).toEqual(["fits.md"]);
  });

  it("opens at most 200 files, nearest the root first", async () => {
    await Promise.all(Array.from({ length: 205 }, (_, i) => put(`a/deep/n${i}.md`, "- deep")));
    await put("z.md", "- top");
    const notes = await findNotes(root);
    expect(opened).toHaveLength(200);
    expect(notes[0]?.source).toBe("z.md");
  });

  it("leaves the source files as they were", async () => {
    await put("notes.md", "# Pets\r\n- one\r\n");
    const before = await stat(join(root, "notes.md"));
    await findNotes(root);
    expect(await readFile(join(root, "notes.md"), "utf8")).toBe("# Pets\r\n- one\r\n");
    expect((await stat(join(root, "notes.md"))).mtimeMs).toBe(before.mtimeMs);
  });

  it("reports a missing folder instead of finding nothing", async () => {
    await expect(findNotes(join(root, "nope"))).rejects.toThrow();
  });
});

describe("splitting a file into notes", () => {
  it("makes a note of each list item and each heading with its prose", async () => {
    await put("a.md", [
      "Intro line.", "", "# Pets", "Pets hatch from eggs.", "They follow you.", "", "- Three at most", "  when equipped",
      "* [ ] Add merging", "  1. Gold first", "", "After the list.", "", "## Trading ##", "## Sell C#", "- yes",
    ].join("\r\n"));
    expect(await found()).toEqual([
      [1, "Intro line."],
      [3, "Pets: Pets hatch from eggs.\nThey follow you.\n\nAfter the list."],
      [7, "Three at most\nwhen equipped"],
      [9, "[ ] Add merging"],
      [10, "Gold first"],
      [14, "Trading"],
      [16, "yes"],
    ]);
  });

  it("reads underlined headings and separators", async () => {
    await put("a.txt", "Pets\n====\nThey hatch.\n\nEggs\n----\n- cost gold\n---\n\nLoose end\n\n-----\n- \n***\n");
    expect(await found()).toEqual([[1, "Pets: They hatch."], [5, "Eggs: Loose end"], [7, "cost gold"]]);
  });

  it("ignores code blocks, comments and front matter without losing line numbers", async () => {
    await put("a.md", "---\ntitle: x\n---\n<!-- - old\n- older -->\n- one\n\n````lua\n```\n# not a heading\n- not a note\n````\n- two\n");
    expect(await found()).toEqual([[6, "one"], [13, "two"]]);
  });

  it("does not make notes of headings that only group others", async () => {
    await put("a.md", "# Game\n## Pets\n- one\n## Boats\n");
    expect(await found()).toEqual([[3, "one"], [4, "Boats"]]);
  });

  it("reads old Windows text and skips binary data", async () => {
    await put("utf16.txt", Buffer.from("\uFEFF- caf\u00e9", "utf16le"));
    await put("ansi.txt", Buffer.from("- caf\u00e9", "latin1"));
    await put("bom.txt", "\uFEFF- caf\u00e9");
    await put("binary.txt", Buffer.from([45, 32, 65, 0, 1, 2]));
    expect((await findNotes(root)).map((note) => note.text)).toEqual(["caf\u00e9", "caf\u00e9", "caf\u00e9"]);
  });

  it("gives valid, unique ids that stay the same when other notes are added", async () => {
    await put("b.md", "- same\n- same\n- other");
    const before = await findNotes(root);
    expect(new Set(before.map((note) => note.id)).size).toBe(3);
    for (const note of before) expect(note.id).toMatch(/^[a-z0-9][a-z0-9-]{0,63}$/);
    await put("a.md", "- new");
    expect((await findNotes(root)).slice(1).map((note) => note.id)).toEqual(before.map((note) => note.id));
  });
});

describe("turning valid notes into changes", () => {
  const rule = (id: string, text: string, status: Rule["status"] = "active"): Rule =>
    ({ id, text, status, build: "not_made", files: [] });
  const system = (id: string, rules: Rule[], status: System["status"] = "active"): System =>
    ({ id, rev: 1, name: id, when: "ship", status, summary: "", why: "", rules, ideas: [] });
  const note = (text: string, mark: Note["mark"], about?: { system: string; rule?: string }): Note => ({
    id: "note-x", text, source: "a.md", ...(mark && { mark }),
    ...(about && { suggested: { mark: "valid" as const, reason: "", by: "claude", about } }),
  });
  const plan = (notes: Note[], systems: System[] = [], rules: string[] = []): Plan => ({
    game: { rev: 1, name: "G", pitch: "", rules }, systems, wires: [], lessons: [], problems: [],
    walkthroughs: [], sections: [], submissions: [], notes, layout: {},
  });

  it("makes a rule of a valid note and a problem of each doubtful one, and leaves the rest out", () => {
    const pets = { system: "pets" };
    const notes = [
      note("suggested only", undefined, pets), note("a", "contradicts", pets), note("b", "look_into", pets),
      note("c", "done", pets), note("d", "outdated", pets), note("Pets hatch", "valid", pets),
    ];
    expect(notesToChanges(plan(notes, [system("pets", [])]))).toMatchObject([
      { type: "add_problem", kind: "contradicts", title: "a", about: [{ system: "pets" }] },
      { type: "add_problem", kind: "look_into", title: "b", about: [{ system: "pets" }] },
      { type: "add_rule", system: "pets", id: expect.any(String), text: "Pets hatch" },
    ]);
  });

  it("opens a problem for a doubtful note even when it is long, repeated or about something that is gone", () => {
    const long = `${"Pets can swim in every lake ".repeat(5)}but not in lava`;
    const doubtful = { ...note(long, "look_into"), suggested: { mark: "look_into" as const, reason: "The plan has no lakes.", by: "claude", about: { system: "pets", rule: "gone" } } };
    const problems = notesToChanges(plan([doubtful, doubtful, note("Boats?", "contradicts", { system: "boats" })], [system("pets", [])]));
    expect(problems).toMatchObject([{ about: [{ system: "pets" }] }, {}, { about: [], title: "Boats?" }]);
    expect(new Set(problems.map((p) => p.type === "add_problem" && p.id)).size).toBe(3);
    const [first] = problems;
    if (first?.type !== "add_problem") throw new Error("expected a problem");
    expect(first.title.length).toBeLessThanOrEqual(80);
    expect(first.detail).toBe(`An old note says: "${long}" The plan has no lakes.`);
  });

  it("does what the notes screen promised", () => {
    const pets = system("pets", [rule("h", "Pets hatch"), rule("fuse", "Pets can fuse", "removed")]);
    const about = { system: "pets" };
    const now = plan([
      note("Pets hatch!", "valid", about), note("Pets glow", "valid", about), note("pets glow", "valid", about), note("Pets can fuse", "valid"),
      note("Boats float", "valid", { system: "boats" }), note("Old", "outdated"), note("Clash", "contradicts", about), note("Why?", "look_into"),
    ], [pets]);
    const changes = notesToChanges(now), shown = previewFinish(now, now.notes);
    expect(changes.flatMap((c) => (c.type === "add_rule" ? [{ text: c.text, system: c.system }] : c.type === "add_game_rule" ? [{ text: c.text }] : []))).toEqual(shown.rules);
    expect(changes.flatMap((c) => (c.type === "add_problem" ? [c.kind] : []))).toEqual(shown.problems.map((p) => p.mark));
    expect(shown).toMatchObject({ rules: [{ text: "Pets glow" }, { text: "Boats float" }], left: [{}, {}, { item: { kind: "rule", rule: "fuse" } }], away: 1 });
  });

  it("leaves out a rule the person removed for the whole game, and says why", () => {
    const now = plan([note("one thumb", "valid")]);
    const gone = { text: "One thumb!", at: "2026-01-01T00:00:00Z", reason: "Tablets" };
    now.game.removedRules = [gone];
    expect(notesToChanges(now)).toEqual([]);
    expect(previewFinish(now, now.notes)).toMatchObject({ rules: [], left: [{ gameRule: gone }] });
  });

  it("makes a game rule when the note is about no system in the plan", () => {
    expect(notesToChanges(plan([note("[x] No pay\nto win", "valid"), note("Boats float", "valid", { system: "boats" })]))).toEqual([
      { type: "add_game_rule", text: "No pay to win" },
      { type: "add_game_rule", text: "Boats float" },
    ]);
  });

  it("adds beside a related rule rather than rewriting it, with its own id", () => {
    const text = "Three pets at most";
    const first = notesToChanges(plan([note(text, "valid", { system: "pets" })], [system("pets", [])]))[0];
    if (first?.type !== "add_rule") throw new Error("expected a rule");
    const pets = system("pets", [rule(first.id, "Something else")]);
    const about = { system: "pets", rule: first.id };
    const changes = notesToChanges(plan([note(text, "valid", about), note(`${text} each`, "valid", about)], [pets]));
    expect(changes.map((change) => change.type)).toEqual(["add_rule", "add_rule"]);
    const ids = changes.map((change) => (change.type === "add_rule" ? change.id : ""));
    expect(new Set([first.id, ...ids]).size).toBe(3);
  });

  it("adds nothing the plan already says", () => {
    const notes = [
      note("pets HATCH!", "valid", { system: "pets" }), note("No pay-to-win.", "valid"),
      note("New one", "valid"), note("new one.", "valid"),
    ];
    expect(notesToChanges(plan(notes, [system("pets", [rule("h", "Pets hatch.")])], ["No pay-to-win"]))).toEqual([
      { type: "add_game_rule", text: "New one" },
    ]);
  });

  it("never brings back what is on hold or removed", () => {
    const systems = [
      system("pets", [rule("fuse", "Pets can fuse", "removed"), rule("ride", "Ride pets", "on_hold")]),
      system("trading", [], "removed"),
    ];
    const notes = [
      note("Fusing costs gold", "valid", { system: "pets", rule: "fuse" }), note("pets can fuse!", "valid"),
      note("ride-pets", "valid", { system: "pets" }), note("Trade anywhere", "valid", { system: "trading" }), note("Trading", "valid"),
    ];
    expect(notesToChanges(plan(notes, systems))).toEqual([]);
  });
});
