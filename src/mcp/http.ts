import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { OAuthServer } from "../oauth.js";
import type { Api } from "../api.js";

export interface HttpOptions {
  port: number;
  host?: string;
  /** Fester Schlüssel für den Zugang im Heimnetz (Bearer oder Pfad /mcp/<secret>). */
  secret: string;
  /** OAuth-Anmeldung für Claude-Connectoren und Apps (optional). */
  oauth?: OAuthServer;
  createServer: () => McpServer;
  health: () => Record<string, unknown>;
  /** JSON-Schnittstelle für die App unter /api/v1 */
  api?: Api;
  log?: (msg: string) => void;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Gerätename zum Zugang: OAuth-Gerät, "Heimnetz" beim festen Schlüssel, sonst null. */
export function deviceFor(req: IncomingMessage, secret: string, oauth?: OAuthServer): string | null {
  const auth = req.headers.authorization ?? "";
  if (!auth.startsWith("Bearer ")) return null;
  const presented = auth.slice(7).trim();
  if (safeEqual(presented, secret)) return "Heimnetz";
  return oauth?.accessInfo(presented)?.device ?? null;
}

/** Erlaubt den Zugang per "Authorization: Bearer <secret>" oder über den Pfad /mcp/<secret>. */
export function isAuthorized(req: IncomingMessage, secret: string, oauth?: OAuthServer): boolean {
  const url = new URL(req.url ?? "/", "http://localhost");
  const auth = req.headers.authorization ?? "";
  if (auth.startsWith("Bearer ")) {
    const presented = auth.slice(7).trim();
    if (safeEqual(presented, secret)) return true;
    if (oauth?.verifyAccessToken(presented)) return true;
  }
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
      if (opts.oauth && (await opts.oauth.handle(req, res))) return;
      if (opts.api && (path === "/api/v1" || path.startsWith("/api/v1/"))) {
        const bearer = (req.headers.authorization ?? "").startsWith("Bearer ") ? (req.headers.authorization ?? "").slice(7).trim() : "";
        if (path === "/api/v1/widget-token" && req.method === "POST" && opts.oauth) {
          const info = opts.oauth.accessInfo(bearer);
          if (!info) return send(res, 401, { error: "Bitte neu anmelden." });
          return send(res, 200, { token: opts.oauth.issueWidgetToken(info.clientId, info.device) });
        }
        // Widget-Token: nur Lesen, nur /api/v1/widget
        const widgetDevice = path === "/api/v1/widget" && req.method === "GET" ? opts.oauth?.widgetInfo(bearer)?.device : undefined;
        if (widgetDevice) return await opts.api.handle(req, res, undefined, widgetDevice);
        const device = deviceFor(req, opts.secret, opts.oauth);
        if (!device) {
          const headers: Record<string, string> = { "content-type": "application/json" };
          if (opts.oauth) headers["www-authenticate"] = `Bearer resource_metadata="${opts.oauth.resourceMetadataUrl(req)}"`;
          res.writeHead(401, headers).end(JSON.stringify({ error: "Bitte neu anmelden." }));
          return;
        }
        const body = req.method === "POST" || req.method === "PUT" ? await readJson(req) : undefined;
        return await opts.api.handle(req, res, body, device);
      }
      if (!(path === "/mcp" || path.startsWith("/mcp/"))) return send(res, 404, { error: "not found" });
      if (!isAuthorized(req, opts.secret, opts.oauth)) {
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (opts.oauth) headers["www-authenticate"] = `Bearer resource_metadata="${opts.oauth.resourceMetadataUrl(req)}"`;
        res.writeHead(401, headers).end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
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
  // Hinter dem Cloudflare-Tunnel: Verbindungen länger offen halten als cloudflared,
  // sonst schließt Node eine Verbindung, die cloudflared gerade wiederverwendet -> 502.
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;
  return new Promise((resolve) => {
    server.listen(opts.port, opts.host ?? "0.0.0.0", () => {
      log(`MCP über HTTP auf Port ${opts.port} (Pfad /mcp)`);
      resolve(server);
    });
  });
}
