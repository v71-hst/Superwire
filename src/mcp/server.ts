// The local MCP endpoint. Only programs on this computer that hold the token get in, and never a web page.

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport as Transport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { AgentApi } from "../shared/types";
import { agentName, INSTRUCTIONS, registerTools } from "./tools";

const ADDRESS = "127.0.0.1";
const MINUTE = 60_000;
/** Agents that crash never say goodbye. One that only sends requests counts as gone after this, the length of a claim. */
const QUIET_MS = 30 * MINUTE;
/** A quiet session may still come back after a long build, so it is kept much longer than it is shown. */
const FORGET_MS = 24 * 60 * MINUTE;

interface Session {
  server: McpServer;
  transport: Transport;
  openRequests: number;
  lastSeen: number;
  /** Shown as connected until then, or for as long as a request is open. */
  goneAt: number;
}

export async function startMcpServer(opts: {
  api: AgentApi;
  port: number;
  token: string;
  onAgents(list: { name: string; session: string }[]): void;
}): Promise<{ port: number; dispose(): Promise<void> }> {
  if (!opts.token) throw new Error("SuperWire cannot start its agent connection without a token.");
  const expected = digest(`Bearer ${opts.token}`);
  const sessions = new Map<string, Session>();
  let announced = "[]";
  let disposed = false;

  function announce(): void {
    if (disposed) return;
    const list = [...sessions]
      .filter(([, s]) => s.server.server.getClientVersion() && (s.openRequests > 0 || Date.now() < s.goneAt))
      .map(([session, s]) => ({ name: agentName(s.server), session }));
    const key = JSON.stringify(list);
    if (key === announced) return;
    announced = key;
    opts.onAgents(list);
  }

  async function openSession(): Promise<Session> {
    const server = new McpServer({ name: "superwire", title: "SuperWire", version: "0.2.0" }, { instructions: INSTRUCTIONS });
    registerTools(server, opts.api);
    const transport = new Transport({
      sessionIdGenerator: randomUUID,
      enableJsonResponse: true,
      onsessioninitialized: (id) => { sessions.set(id, session); },
    });
    const session: Session = { server, transport, openRequests: 0, lastSeen: Date.now(), goneAt: Date.now() + QUIET_MS };
    server.server.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
      announce();
    };
    await server.connect(transport);
    return session;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (disposed) return refuse(res, 503, "SuperWire is closing.");
    if (req.headers.origin !== undefined) return refuse(res, 403, "Web pages may not use SuperWire.");
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(req.headers.host ?? "")) return refuse(res, 403, `Use http://${ADDRESS} to reach SuperWire.`);
    if (req.url?.split("?")[0] !== "/mcp") return refuse(res, 404, "SuperWire answers at /mcp.");
    if (!timingSafeEqual(digest(req.headers.authorization ?? ""), expected)) {
      res.setHeader("WWW-Authenticate", "Bearer");
      return refuse(res, 401, "The SuperWire token is missing or wrong. Open SuperWire in VS Code and connect this agent again.");
    }

    const id = req.headers["mcp-session-id"];
    const known = typeof id === "string" ? sessions.get(id) : undefined;
    if (id !== undefined && !known) return refuse(res, 404, "This SuperWire session has ended. Connect again.");
    if (!known && req.method !== "POST") return refuse(res, 400, "Start a session with initialize first.");
    const session = known ?? await openSession();

    session.openRequests++;
    res.once("close", () => {
      session.openRequests--;
      session.lastSeen = Date.now();
      // Agents keep one GET open while they run and reopen it if it drops, so losing it means they probably quit.
      session.goneAt = session.lastSeen + (req.method === "GET" ? MINUTE : QUIET_MS);
      announce();
      // A first request that was not a valid initialize leaves nothing worth keeping.
      if (!session.transport.sessionId) void session.server.close();
    });
    await answer(session.transport, req, res);
  }

  const http = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else refuse(res, 500, "SuperWire could not answer. Try again.");
    });
  });

  await new Promise<void>((resolve, reject) => {
    http.once("error", (error: NodeJS.ErrnoException) => reject(error.code === "EADDRINUSE" ? new Error(
      `Port ${opts.port} is already in use, so agents cannot connect. Close other VS Code windows with a copy of this game, or the program that uses the port, then try again. Your plan is safe, and you can keep using it.`,
      { cause: error },
    ) : error));
    http.listen(opts.port, ADDRESS, resolve);
  });

  const sweep = setInterval(() => {
    for (const session of sessions.values()) {
      if (session.openRequests === 0 && Date.now() - session.lastSeen > FORGET_MS) void session.server.close();
    }
    announce();
  }, MINUTE);
  sweep.unref();

  let closing: Promise<void> | undefined;
  async function close(): Promise<void> {
    disposed = true;
    clearInterval(sweep);
    const closed = new Promise<void>((resolve) => http.close(() => resolve()));
    await Promise.all([...sessions.values()].map((session) => session.server.close()));
    http.closeAllConnections();
    await closed;
  }

  return { port: (http.address() as AddressInfo).port, dispose: () => (closing ??= close()) };
}

/**
 * Sends replies in chunks, without Content-Length, which is why the SDK's own Node wrapper is not used.
 * Some security software inspects local MCP traffic and corrupts replies that carry a Content-Length.
 */
async function answer(transport: Transport, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) if (value !== undefined) headers.set(name, String(value));
  const body = req.method === "POST" ? { body: Readable.toWeb(req) as ReadableStream, duplex: "half" } : {};
  const reply = await transport.handleRequest(new Request(`http://${ADDRESS}/mcp`, { method: req.method, headers, ...body }));

  res.writeHead(reply.status, Object.fromEntries(reply.headers));
  if (!reply.body) return void res.end();
  // An event stream may stay silent for a long time, and the agent waits for the headers.
  res.flushHeaders();
  // Fails only when the agent hangs up first, and then nobody is left to tell.
  await pipeline(Readable.fromWeb(reply.body as Parameters<typeof Readable.fromWeb>[0]), res).catch(() => undefined);
}

/** Hashing first gives both sides the same length, which a constant-time comparison needs. */
const digest = (value: string) => createHash("sha256").update(value).digest();

function refuse(res: ServerResponse, status: number, message: string): void {
  // The body was not read, so this connection cannot be used again.
  res.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}
