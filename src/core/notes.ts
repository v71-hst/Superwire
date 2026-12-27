import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, statSync, type Dirent } from "node:fs";
import { lstat, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Id, Note } from "../shared/types";

const MAX_FILES = 200;
/** Files Git ignores are taken out of the list afterwards, so more than MAX_FILES are listed first. */
const MAX_LISTED = 2000;
const GIT_MS = 20_000;
const MAX_BYTES = 200 * 1024;

const DEPENDENCY_FOLDERS = new Set([
  "node_modules", "bower_components", "jspm_packages", "site-packages",
  "_index", "roblox_packages", "luau_packages", // Roblox package managers: Wally and pesde
]);
/** Often third-party code, but also plausible names for a game's own folder, so only the boilerplate is skipped. */
const MAYBE_DEPENDENCY_FOLDERS = new Set(["vendor", "third_party", "third-party", "deps", "external", "addons"]);
const BOILERPLATE = /^(readme|changelog|changes|history|contributing|security|code_of_conduct)\b/i;
const AGENT_FILES = /^(claude|agents?|gemini|codex|copilot-instructions|skill)(\.(local|override))?\.(md|txt)$/i;
const NEVER_NOTES = /^((licen[sc]e|copying|notice|third[-_]?party[-_]?notices?)\b.*|cmakelists\.txt|robots\.txt|.*requirements.*\.txt)$/i;

/**
 * Finds old notes in a project. Source files are only read, never changed. Files Git ignores are not even opened:
 * notes are saved in a file people share through Git, and what someone keeps out of Git may be a password.
 */
export async function findNotes(root: string): Promise<Note[]> {
  const notes: Note[] = [];
  const taken = new Set<Id>();
  const { files, ignoreRules } = await listNoteFiles(root);
  for (const source of (await withoutIgnored(root, files, ignoreRules)).slice(0, MAX_FILES)) {
    let text: string;
    try {
      text = decode(await readFile(join(root, source)));
    } catch {
      continue; // Locked or deleted since it was listed. One bad file must not stop the search.
    }
    if (text.includes("\0")) continue; // Not text, whatever its name says.
    for (const found of splitNotes(text, /\.md$/i.test(source))) {
      notes.push({ id: noteId(source, found.text, taken), text: found.text, source, line: found.line });
    }
  }
  return notes;
}

/** Paths relative to root, those nearest the root first so the file limit drops the deepest ones. */
async function listNoteFiles(root: string): Promise<{ files: string[]; ignoreRules: boolean }> {
  const files: string[] = [];
  let ignoreRules = false;
  let folders = [{ path: "", maybeDependency: false }];
  while (folders.length > 0) {
    const deeper: typeof folders = [];
    for (const folder of folders) {
      let entries: Dirent[];
      try {
        entries = await readdir(join(root, folder.path), { withFileTypes: true });
      } catch (error) {
        if (folder.path === "") throw error;
        continue;
      }
      // Another repository inside this one, such as a shared library. Its notes belong to that project.
      if (folder.path !== "" && entries.some((entry) => entry.name === ".git")) continue;
      ignoreRules ||= entries.some((entry) => entry.name === ".gitignore");
      entries.sort((a, b) => (a.name < b.name ? -1 : 1));
      for (const entry of entries) {
        const path = folder.path + entry.name;
        const name = entry.name.toLowerCase();
        // Links report neither isDirectory nor isFile, so one named notes.md can never lead to a code file.
        if (entry.isDirectory()) {
          if (name.startsWith(".") || DEPENDENCY_FOLDERS.has(name)) continue;
          deeper.push({ path: `${path}/`, maybeDependency: folder.maybeDependency || MAYBE_DEPENDENCY_FOLDERS.has(name) });
        } else if (entry.isFile() && isNoteName(entry.name, folder.maybeDependency) && (await fits(join(root, path)))) {
          files.push(path);
          if (files.length === MAX_LISTED) return { files, ignoreRules };
        }
      }
    }
    folders = deeper;
  }
  return { files, ignoreRules };
}

/** Asks Git itself, because only Git knows all its rules. Finds nothing when Git cannot say which files are private. */
async function withoutIgnored(root: string, files: string[], ignoreRules: boolean): Promise<string[]> {
  const isRepo = isInRepo(root);
  if (files.length === 0 || (!isRepo && !ignoreRules)) return files;
  // The rules may be there before the repository is. Git only answers inside one, so it gets an empty one elsewhere.
  const stand = isRepo ? null : await mkdtemp(join(tmpdir(), "superwire-ignore-"));
  try {
    if (stand) await git(["init", "--quiet", stand], "", [0]);
    const where = stand ? [`--git-dir=${join(stand, ".git")}`, `--work-tree=${root}`] : [];
    // Exit code 1 means that none of the files are ignored.
    const answer = await git(["-C", root, ...where, "check-ignore", "-z", "--stdin"], files.join("\0"), [0, 1]);
    const ignored = new Set(answer.split("\0"));
    return files.filter((file) => !ignored.has(file));
  } catch (error) {
    console.warn("SuperWire: old notes were not looked for, because Git could not say which files are private.", error);
    return [];
  } finally {
    if (stand) await rm(stand, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
  }
}

function isInRepo(root: string): boolean {
  for (let folder = resolve(root); ; folder = dirname(folder)) {
    const git = join(folder, ".git");
    // A folder with nothing usable in it is not a repository. In a worktree or submodule it is a file.
    if (existsSync(join(git, "HEAD")) || statSync(git, { throwIfNoEntry: false })?.isFile()) return true;
    if (dirname(folder) === folder) return false;
  }
}

function git(args: string[], input: string, allowed: number[]): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn("git", ["-c", "core.fsmonitor=false", ...args], {
      // Windows looks for programs in the working folder first, and a game folder could hold its own git.exe.
      cwd: dirname(process.execPath),
      env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))),
      windowsHide: true, timeout: GIT_MS,
    });
    let output = "", problem = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => { output += text; });
    child.stderr.setEncoding("utf8").on("data", (text: string) => { problem += text; });
    // Git may stop before it has read everything. Its exit code says why.
    child.stdin.on("error", () => undefined);
    child.on("error", fail);
    child.on("close", (code) => (code !== null && allowed.includes(code) ? done(output) : fail(new Error(problem.trim() || `git stopped with ${code}`))));
    child.stdin.end(input);
  });
}

function isNoteName(name: string, maybeDependency: boolean): boolean {
  if (!/^[^.].*\.(md|txt)$/i.test(name) || AGENT_FILES.test(name) || NEVER_NOTES.test(name)) return false;
  return !(maybeDependency && BOILERPLATE.test(name));
}

async function fits(path: string): Promise<boolean> {
  try {
    const stat = await lstat(path);
    return stat.isFile() && stat.size <= MAX_BYTES;
  } catch {
    return false;
  }
}

/** Old Windows notes are often UTF-16 or the system code page rather than UTF-8. */
function decode(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.toString("utf16le", 2);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return bytes.toString("latin1");
  }
}

/** Built from the content, so finding notes again gives the same ids and never reuses an archived one. */
function noteId(source: string, text: string, taken: Set<Id>): Id {
  for (let copy = 0; ; copy++) {
    const hash = createHash("sha256").update(JSON.stringify([source, text, copy])).digest("hex");
    const id = `note-${hash.slice(0, 10)}`;
    if (taken.has(id)) continue;
    taken.add(id);
    return id;
  }
}

interface Found { text: string; line: number }

/** Each list item is one note, and so is each heading together with the prose under it. */
function splitNotes(text: string, markdown: boolean): Found[] {
  const found: Found[] = [];
  const add = (body: string, line: number) => {
    if (/[\p{L}\p{N}]/u.test(body)) found.push({ text: body, line });
  };

  let heading: (Found & { level: number }) | null = null;
  let hasContent = false;
  let prose: string[] = [];
  let proseLine = 0;
  let item: { lines: string[]; line: number; indent: number } | null = null;
  let fence: string | null = null;
  let afterBlank = true;

  const endItem = () => {
    if (item) add(item.lines.join("\n").trim(), item.line);
    item = null;
  };
  /** nextLevel is the level of the heading that ends this section, or 0 at the end of the file. */
  const endSection = (nextLevel: number) => {
    endItem();
    const body = prose.join("\n").replace(/\n{3,}/g, "\n\n").trim();
    if (body) add(heading ? withHeading(heading.text, body) : body, heading?.line ?? proseLine);
    // A heading with nothing below it can be the whole note. One that only groups others is not.
    else if (heading && !hasContent && nextLevel <= heading.level) add(heading.text, heading.line);
    prose = [];
  };
  const startSection = (title: string, level: number, line: number) => {
    endSection(level);
    heading = { text: title, level, line };
    hasContent = false;
    afterBlank = true;
  };

  const lines = (markdown ? blankOutHidden(text) : text).split(/\r\n|\r|\n/);
  lines.forEach((raw, index) => {
    const number = index + 1;
    const line = (markdown ? raw.replace(/^\s*(?:>\s?)+/, "") : raw).trimEnd();

    if (markdown) {
      const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
      if (fence) {
        if (marker?.[1]?.startsWith(fence) && !marker[2]) fence = null;
        return;
      }
      if (marker?.[1]) {
        fence = marker[1];
        hasContent = true;
        return;
      }
    }

    if (!line) {
      if (!item && prose.length > 0) prose.push("");
      afterBlank = true;
      return;
    }

    const title = /^ {0,3}(#{1,6})[ \t]+(\S.*)$/.exec(line);
    if (title?.[1] && title[2]) {
      startSection(title[2].replace(/[ \t]#+$/, "").trim(), title[1].length, number);
      return;
    }

    const underline = /^ {0,3}(?:(=+)|-{2,})$/.exec(line);
    const above = prose.at(-1);
    if (underline && !item && !afterBlank && above && !prose.at(-2)) {
      prose.pop();
      startSection(above.trim(), underline[1] ? 1 : 2, number - 1);
      return;
    }

    if (/^\s*([-*_=~])(?:\s*\1){2,}$/.test(line)) {
      endItem();
      afterBlank = true;
      return;
    }

    const bullet = /^(\s*)(?:[-*+•]$|(?:[-*+•]|\d{1,3}[.)])\s+(\S.*)$)/.exec(line);
    if (bullet) {
      endItem();
      item = { lines: [bullet[2] ?? ""], line: number, indent: bullet[1]?.length ?? 0 };
      hasContent = true;
    } else if (item && (!afterBlank || line.search(/\S/) > item.indent)) {
      item.lines.push(line.trim());
    } else {
      endItem();
      if (prose.length === 0) proseLine = number;
      prose.push(line);
    }
    afterBlank = false;
  });
  endSection(0);

  return found.sort((a, b) => a.line - b.line);
}

function withHeading(heading: string, body: string): string {
  return /[?!.:]$/.test(heading) ? `${heading} ${body}` : `${heading}: ${body}`;
}

/** Empties front matter and HTML comments, keeping the line breaks so line numbers stay right. */
function blankOutHidden(text: string): string {
  const blank = (hidden: string) => hidden.replace(/[^\r\n]/g, "");
  return text
    .replace(/^---\r?\n[\w-]+:[\s\S]*?\r?\n(?:---|\.\.\.)(?=\r?\n|$)/, blank)
    .replace(/<!--[\s\S]*?-->/g, blank);
}
