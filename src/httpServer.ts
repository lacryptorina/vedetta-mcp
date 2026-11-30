/**
 * httpServer.ts — hosted mode for vedetta-mcp.
 *
 * Streamable HTTP transport over plain node:http (no framework dep). Every
 * request must carry `Authorization: Bearer <ledger-token>`. Tokens map to a
 * credit balance; each paid call reserves that balance before the upstream
 * request. One McpServer instance per session (SDK pattern), sessions keyed
 * by id. Idle sessions are swept, and each token has a session cap.
 */
import { randomUUID } from "node:crypto";
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Ledger } from "./ledger.js";
import { buildMcpServer, ROUTES, RouteSpec, GLOBAL_CAP_USD, BASE_URL, DISCLAIMER } from "./routes.js";

export interface HttpOptions {
  port: number;
  ledger: Ledger;
  markupPct: number; // debited price = listed price * (1 + markup/100)
  host?: string;
}

export const IDLE_TTL_MS = 30 * 60_000; // abandoned sessions are swept after 30 min idle
export const MAX_SESSIONS_PER_TOKEN = 8;
const SWEEP_INTERVAL_MS = 60_000;

export function idleSessionIds(
  entries: Array<{ id: string; lastSeenAt: number }>,
  now: number,
  ttlMs = IDLE_TTL_MS,
): string[] {
  return entries.filter(entry => now - entry.lastSeenAt > ttlMs).map(entry => entry.id);
}

/** Insert a session only when this token is under the cap. Synchronous, so the
 * slot is claimed before any later await. */
export function claimSessionSlot<T>(
  sessions: Map<string, T>,
  tokenOf: (session: T) => string,
  token: string,
  id: string,
  session: T,
  max = MAX_SESSIONS_PER_TOKEN,
): boolean {
  if (sessions.has(id)) return false;
  let open = 0;
  for (const existing of sessions.values()) if (tokenOf(existing) === token) open++;
  if (open >= max) return false;
  sessions.set(id, session);
  return true;
}

export function httpFailure(
  err: unknown,
  method: string,
  url: string | undefined,
  token: string | undefined,
): { status: 500; body: string; log: string } {
  const errText = err instanceof Error ? (err.stack || err.message) : String(err);
  const shown = token ? token.slice(0, 12) : "none";
  return {
    status: 500,
    body: JSON.stringify({ error: "Internal server error" }),
    log: `[http] 500 ${method} ${url ?? ""} token ${shown}: ${errText}`,
  };
}

interface Session {
  transport: StreamableHTTPServerTransport;
  token: string;
  server: McpServer;
  lastSeenAt: number;
}

export async function startHttpServer(opts: HttpOptions): Promise<{ port: number; close: () => Promise<void> }> {
  const { port, ledger, markupPct } = opts;
  const sessions = new Map<string, Session>();

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      // --- health (public — no auth; used by uptime monitors via /mcp-health) ---
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, service: "vedetta-mcp", tool_count: Object.keys(ROUTES).length }));
        return;
      }

      // --- auth -----------------------------------------------------------------
      const authHeader = req.headers.authorization || "";
      const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      if (!token || !ledger.get(token)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized: a Bearer token is required. Hosted access is invite-only; email vedetta@dethboy.com, or use the npm package: npx -y vedetta-mcp@latest" }));
        return;
      }
      const rec = ledger.get(token)!;

      // --- MCP path -------------------------------------------------------------
      if (req.method === "POST" && req.url === "/mcp") {
        const sessionId = String(req.headers["mcp-session-id"] || "");
        let session: Session | undefined = sessions.get(sessionId);

        if (!session) {
          // Claim the slot before connect() so parallel opens cannot pass the cap.
          const sid = randomUUID();
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => sid,
          });
          const serverMcp = buildMcpServer({ ledger, token, markupPct });
          session = { transport, token, server: serverMcp, lastSeenAt: Date.now() };
          if (!claimSessionSlot(sessions, s => s.token, token, sid, session)) {
            serverMcp.close().catch(() => {});
            transport.close().catch(() => {});
            res.writeHead(429, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Too many sessions for this token" }));
            return;
          }
          try {
            await serverMcp.connect(transport);
          } catch (err) {
            sessions.delete(sid);
            throw err;
          }
          transport.onclose = () => {
            sessions.delete(sid);
            serverMcp.close().catch(() => {});
          };
        }
        session.lastSeenAt = Date.now();

        // token must match the session's token
        if (session.token !== token) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Unauthorized: token mismatch for this session" }));
          return;
        }

        await session.transport.handleRequest(req, res);
        return;
      }

      if (req.method === "DELETE" && req.url === "/mcp") {
        const sessionId = String(req.headers["mcp-session-id"] || "");
        const session = sessions.get(sessionId);
        if (session) {
          await session.transport.close();
          sessions.delete(sessionId);
        }
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found. Use POST /mcp (Streamable HTTP), GET /health." }));
    } catch (err) {
      const rawAuth = req.headers.authorization;
      const logToken = typeof rawAuth === "string" && rawAuth.startsWith("Bearer ") ? rawAuth.slice(7).trim() : undefined;
      const failure = httpFailure(err, req.method || "", req.url, logToken);
      console.error(failure.log);
      if (res.headersSent) return;
      res.writeHead(failure.status, { "Content-Type": "application/json" });
      res.end(failure.body);
    }
  });

  function sweepIdleSessions(): void {
    const now = Date.now();
    const idle = new Set(idleSessionIds([...sessions.entries()].map(([id, s]) => ({ id, lastSeenAt: s.lastSeenAt })), now));
    for (const [sid, s] of sessions) {
      if (!idle.has(sid)) continue;
      sessions.delete(sid);
      console.error(`[sessions] swept idle session ${sid} (token ${s.token.slice(0, 12)}…, idle ${Math.round((now - s.lastSeenAt) / 60000)} min)`);
      s.transport.close().catch(() => {});
      s.server.close().catch(() => {});
    }
  }

  const sweep = setInterval(sweepIdleSessions, SWEEP_INTERVAL_MS);
  sweep.unref(); // must not keep the process alive on its own

  const host = opts.host || "127.0.0.1";
  let boundPort = port;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      const addr = server.address();
      if (addr && typeof addr === "object") boundPort = addr.port;
      resolve();
    });
  });

  console.error(`vedetta-mcp HTTP running on http://${host}:${boundPort}/mcp`);
  console.error(`  base: ${BASE_URL} | routes: ${Object.keys(ROUTES).length} | markup: ${markupPct}%`);
  console.error(`  ledger: ${process.env.VEDETTA_LEDGER_PATH || "~/.vedetta-mcp/ledger.json"}`);
  console.error(`  sessions: idle ${IDLE_TTL_MS / 60_000} min, max ${MAX_SESSIONS_PER_TOKEN} per token`);

  return {
    port: boundPort,
    close: () => new Promise((resolve, reject) => {
      clearInterval(sweep);
      for (const s of sessions.values()) {
        s.transport.close().catch(() => {});
        s.server.close().catch(() => {});
      }
      sessions.clear();
      server.close(err => err ? reject(err) : resolve());
    }),
  };
}
