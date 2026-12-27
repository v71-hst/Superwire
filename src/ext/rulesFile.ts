import { randomBytes } from "node:crypto";
import { readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { SuperWireError } from "../shared/types";

export type AgentKind = "claude" | "codex";

const START = "<!-- superwire:start -->";
const END = "<!-- superwire:end -->";

// This file is shared through Git, so it must never name a port, a token or anything about one computer.
const SECTION = `${START}
## SuperWire game plan

How this game should work is kept in SuperWire, which you reach through its MCP tools. The plan decides, not the code and not old notes.

1. **Read first.** Call \`get_overview\` at the start of every task, before you plan or write anything.
2. **Open before touching.** Call \`open_system\` for each system your work touches, and follow its rules and lessons.
3. **Claim before building.** Call \`claim\` on the system. If another agent has it, work on something else.
4. **Never rebuild what is off limits.** Anything on hold or removed stays that way. Do not build it, add it back or make it again under another name. If it seems needed, ask the person.
5. **Suggest, do not decide.** Send design changes with \`propose_change\`. They do not count until the person approves them.
6. **Report after.** Call \`submit_report\` with what you made, its files, the tests you really ran and their results, and what the next agent should know.

Never edit the \`.superwire\` folder by hand. If several SuperWire servers are listed, use the one named after this game's folder. If its tools are missing, ask the person to open this game in VS Code instead of guessing the plan.
${END}`;

export interface RulesEdit {
  /** The real file, with links followed, so the person sees what is truly written to. */
  file: string;
  change: "create" | "add" | "update" | "none";
  apply(): Promise<void>;
}

/** Works out the change to CLAUDE.md or AGENTS.md without writing anything. */
export async function planRulesFile(agent: AgentKind, root: string): Promise<RulesEdit> {
  const file = await followLinks(join(root, await rulesFileName(agent, root)));
  const before = await readText(file);
  const after = withSection(before ?? "", basename(file));
  const change = before === null ? "create" : before === after ? "none" : before.includes(START) ? "update" : "add";
  return {
    file,
    change,
    async apply() {
      // Read again: the person may have edited the file while the question was open.
      const now = await readText(file);
      const next = withSection(now ?? "", basename(file));
      if (next !== now) await writeWhole(file, next, 0o644);
    },
  };
}

/** Codex reads AGENTS.override.md instead of AGENTS.md when it is there and not empty. */
async function rulesFileName(agent: AgentKind, root: string): Promise<string> {
  if (agent === "claude") return "CLAUDE.md";
  const override = await readText(join(root, "AGENTS.override.md"));
  return override?.trim() ? "AGENTS.override.md" : "AGENTS.md";
}

/** Adds the SuperWire section, or replaces the one between the markers. Every other character stays. */
export function withSection(text: string, name = "The file"): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const section = SECTION.replaceAll("\n", eol);
  const start = text.indexOf(START);
  const end = text.indexOf(END);

  if (start === -1 && end === -1) {
    const body = text.replace(/\s+$/, "");
    return (body === "" || body === "\uFEFF" ? body : body + eol + eol) + section + eol;
  }
  if (start === -1 || end < start || start !== text.lastIndexOf(START) || end !== text.lastIndexOf(END)) {
    throw new SuperWireError("invalid", `${name} has broken SuperWire markers. Delete every "${START}" and "${END}" line in it, and the text between them, then connect again.`);
  }
  return text.slice(0, start) + section + text.slice(end + END.length);
}

// ---------- Careful file handling, shared with connectAgent.ts ----------

export async function followLinks(file: string): Promise<string> {
  return realpath(file).catch((error: unknown) => {
    if (isMissing(error)) return file;
    throw error;
  });
}

/** null when there is no file. Refuses text it could not write back unchanged. */
export async function readText(file: string): Promise<string | null> {
  let bytes: Buffer;
  try {
    bytes = await readFile(file);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new SuperWireError("invalid", `${basename(file)} is not saved as UTF-8, so SuperWire left it alone. Save it as UTF-8 and connect again.`);
  }
}

/** Writes to a temporary file and renames it, so a crash never leaves half a file. Keeps the file's permissions. */
export async function writeWhole(file: string, text: string, newFileMode: number): Promise<void> {
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  const mode = await stat(file).then((info) => info.mode & 0o777, () => newFileMode);
  try {
    await writeFile(temporary, text, { mode, flag: "wx" });
    await rename(temporary, file);
  } catch {
    await rm(temporary, { force: true });
    throw new SuperWireError("invalid", `SuperWire could not save ${basename(file)}. Check that it is not read-only or open in another program, then try again.`);
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
