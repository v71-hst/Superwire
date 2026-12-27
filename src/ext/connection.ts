import { randomBytes, randomInt } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, relative } from "node:path";
import { SuperWireError, type Store } from "../shared/types";

export interface Connection {
  port: number;
  token: string;
}

const FILE = "connection.json";
// Below the ranges Windows, macOS and Linux hand out to outgoing connections, so the kept port stays free.
const FIRST_PORT = 20000;
const LAST_PORT = 32767;

/**
 * The port and token agents use for this game. Made once, then kept so agents stay connected. A copied or moved folder
 * gets its own: with the original's, whichever copy is open would answer the agents of the other one.
 */
export async function loadConnection(store: Store): Promise<Connection> {
  if (!(await store.exists())) throw new SuperWireError("no_plan", "Create a game plan in this folder first, then connect an agent.");

  // The real path, so opening the folder through a link does not look like a copy.
  const root = await realpath(store.root);
  const saved = await readSaved(store, root);
  const port = isPort(saved.port) ? saved.port : await freePort();
  if (port === saved.port && isToken(saved.token)) return { port, token: saved.token };

  await keepOutOfGit(store.root);
  await store.writeLocal(FILE, { root, port, token: isToken(saved.token) ? saved.token : randomBytes(32).toString("base64url") });

  // Read it back: if a second window did this at the same moment, both should use what is on disk.
  const kept = await readSaved(store, root);
  if (!isPort(kept.port) || !isToken(kept.token)) {
    throw new SuperWireError("corrupt", "SuperWire could not save its connection details. Check that this folder can be written to, then try again.");
  }
  return { port: kept.port, token: kept.token };
}

/** Nothing when the file was made for another folder. */
async function readSaved(store: Store, root: string): Promise<{ port?: unknown; token?: unknown }> {
  try {
    const saved = await store.readLocal<{ root?: unknown; port?: unknown; token?: unknown } | null>(FILE, null);
    return typeof saved?.root === "string" && relative(saved.root, root) === "" ? saved : {};
  } catch (error) {
    if (error instanceof SuperWireError && error.code === "corrupt") return {};
    throw error;
  }
}

function isPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1024 && value <= 65535;
}

function isToken(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{32,}$/.test(value);
}

/** A fresh clone has no local folder, so its ignore file must exist before the token does. */
async function keepOutOfGit(root: string): Promise<void> {
  const folder = join(root, ".superwire", "local");
  const ignore = join(folder, ".gitignore");
  await mkdir(folder, { recursive: true });
  const current = await readFile(ignore, "utf8").catch(() => "");
  if (current.trim() !== "*") await writeFile(ignore, "*\n");
}

async function freePort(): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const port = randomInt(FIRST_PORT, LAST_PORT + 1);
    if (await canListen(port)) return port;
  }
  throw new SuperWireError("invalid", "SuperWire could not find a free port on this computer. Close some programs and try again.");
}

function canListen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => server.close(() => resolve(true)));
  });
}
