import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

export interface HttpOptions {
  port: number;
  host?: string;
  secret: string;
  createServer: () => McpServer;
  health: () => Record<string, unknown>;
  log?: (msg: string) => void;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Erlaubt den Zugang per "Authorization: Bearer <secret>" oder über den Pfad /mcp/<secret>. */
export function isAuthorized(req: IncomingMessage, secret: string): boolean {
  const url = new URL(req.url ?? "/", "http://localhost");
  const auth = req.headers.authorization ?? "";
  if (auth.startsWith("Bearer ") && safeEqual(auth.slice(7).trim(), secret)) return true;
  const m = url.pathname.match(/^\/mcp\/([^/]+)\/?$/);
  return !!m && safeEqual(decodeURIComponent(m[1]), secret);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new Error("Anfrage zu groß");
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : undefined;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

export function startHttpServer(opts: HttpOptions): Promise<Server> {
  const log = opts.log ?? ((m: string) => console.error(`[mcp] ${m}`));
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    try {
      if (path === "/health") return send(res, 200, opts.health());
      if (!(path === "/mcp" || path.startsWith("/mcp/"))) return send(res, 404, { error: "not found" });
      if (!isAuthorized(req, opts.secret)) return send(res, 401, { error: "unauthorized" });
      if (req.method !== "POST") {
        return send(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
      }
      const body = await readJson(req);
      // Zustandsloser Betrieb: pro Anfrage ein frischer MCP-Server, der HCU-Client wird geteilt.
      const mcp = opts.createServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err: any) {
      log(`Fehler bei ${req.method} ${path}: ${err?.message ?? err}`);
      if (!res.headersSent) send(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: "Bad request" }, id: null });
    }
  });
  return new Promise((resolve) => {
    server.listen(opts.port, opts.host ?? "0.0.0.0", () => {
      log(`MCP über HTTP auf Port ${opts.port} (Pfad /mcp)`);
      resolve(server);
    });
  });
}
