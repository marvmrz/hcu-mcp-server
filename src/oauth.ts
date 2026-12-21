/**
 * Minimaler OAuth-2.1-Autorisierungsserver für genau einen Haushalt.
 *
 * - Dynamische Client-Registrierung (RFC 7591), damit Claude sich selbst anmelden kann
 * - Authorization Code mit PKCE (S256), Anmeldung mit einer PIN, die nur in HCUweb steht
 * - Refresh-Tokens werden bei jeder Nutzung ersetzt und gehasht in /data gespeichert
 * - Nach 5 falschen PINs ist die Anmeldung 15 Minuten gesperrt
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { JsonStore } from "./store.js";

interface Client {
  client_id: string;
  client_name?: string;
  redirect_uris: string[];
  created: number;
}
interface RefreshEntry {
  clientId: string;
  exp: number;
  /** Name, den die Person bei der Anmeldung vergibt, z. B. "Katrins iPhone" */
  device?: string;
  since?: number;
}
export interface OAuthData {
  clients: Record<string, Client>;
  refresh: Record<string, RefreshEntry>;
  /** Nur-Lese-Tokens für iPhone-Widgets (Hash -> Zugang), eines pro Gerät */
  widget?: Record<string, { clientId: string; device: string; since: number }>;
}
interface PendingCode {
  clientId: string;
  device: string;
  redirectUri: string;
  challenge: string;
  exp: number;
}

export interface OAuthOptions {
  store: JsonStore<OAuthData>;
  getPin: () => string;
  /** Feste öffentliche Adresse, z. B. https://hcu.example.de. Sonst aus den Headern abgeleitet. */
  publicUrl?: () => string | null;
  accessTtlSec?: number;
  refreshTtlSec?: number;
  now?: () => number;
}

const MAX_CLIENTS = 50;
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const token = (bytes = 32) => randomBytes(bytes).toString("base64url");

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function isLoopback(u: URL): boolean {
  return u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]");
}

/** Privates App-Schema in umgekehrter Domain-Schreibweise, z. B. dev.marvinmerz.heizung:/oauth (RFC 8252 7.1). */
export function isPrivateScheme(u: URL): boolean {
  const scheme = u.protocol.slice(0, -1);
  return /^[a-z][a-z0-9+-]*(\.[a-z0-9+-]+)+$/.test(scheme);
}

function validRedirect(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (u.protocol === "https:" || isLoopback(u) || isPrivateScheme(u)) && !u.hash;
  } catch {
    return false;
  }
}

/** Exakter Vergleich; bei Loopback-Adressen wird der Port ignoriert (RFC 8252). */
export function redirectMatches(registered: string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  let req: URL;
  try {
    req = new URL(requested);
  } catch {
    return false;
  }
  if (!isLoopback(req)) return false;
  return registered.some((r) => {
    try {
      const reg = new URL(r);
      return isLoopback(reg) && reg.hostname === req.hostname && reg.pathname === req.pathname && reg.search === req.search;
    } catch {
      return false;
    }
  });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 100_000) throw new Error("Anfrage zu groß");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...extra }).end(JSON.stringify(body));
}

export class OAuthServer {
  private codes = new Map<string, PendingCode>();
  private access = new Map<string, { clientId: string; exp: number; device: string }>();
  private fails = 0;
  private lockedUntil = 0;
  private readonly now: () => number;

  constructor(private readonly opts: OAuthOptions) {
    this.now = opts.now ?? Date.now;
  }

  baseUrl(req: IncomingMessage): string {
    const fixed = this.opts.publicUrl?.();
    if (fixed) return fixed.replace(/\/+$/, "");
    const proto = (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0].trim() ?? "http";
    const host = (req.headers["x-forwarded-host"] as string | undefined) ?? req.headers.host ?? "localhost";
    return `${proto}://${host}`;
  }

  resourceMetadataUrl(req: IncomingMessage): string {
    return `${this.baseUrl(req)}/.well-known/oauth-protected-resource`;
  }

  /** Prüft ein Bearer-Token für /mcp. */
  verifyAccessToken(raw: string): boolean {
    return this.accessInfo(raw) !== null;
  }

  /** Gerät und Client zu einem gültigen Bearer-Token, sonst null. */
  accessInfo(raw: string): { clientId: string; device: string } | null {
    const entry = this.access.get(sha(raw));
    if (!entry) return null;
    if (entry.exp < this.now()) {
      this.access.delete(sha(raw));
      return null;
    }
    return { clientId: entry.clientId, device: entry.device };
  }

  /** Bearbeitet OAuth-Pfade. Gibt false zurück, wenn der Pfad nicht dazugehört. */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const p = url.pathname;
    const base = this.baseUrl(req);

    if (req.method === "GET" && (p === "/.well-known/oauth-protected-resource" || p === "/.well-known/oauth-protected-resource/mcp")) {
      sendJson(res, 200, { resource: `${base}/mcp`, authorization_servers: [base], bearer_methods_supported: ["header"] });
      return true;
    }
    if (req.method === "GET" && (p === "/.well-known/oauth-authorization-server" || p === "/.well-known/openid-configuration")) {
      sendJson(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
      return true;
    }
    if (p === "/register" && req.method === "POST") return this.register(req, res).then(() => true);
    if (p === "/authorize" && req.method === "GET") {
      this.authorizePage(res, Object.fromEntries(url.searchParams));
      return true;
    }
    if (p === "/authorize" && req.method === "POST") {
      const params = Object.fromEntries(new URLSearchParams(await readBody(req)));
      this.authorizeSubmit(res, params);
      return true;
    }
    if (p === "/token" && req.method === "POST") {
      const params = Object.fromEntries(new URLSearchParams(await readBody(req)));
      this.tokenEndpoint(res, params);
      return true;
    }
    return false;
  }

  // --- Registrierung -------------------------------------------------------

  private async register(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: any;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: "invalid_client_metadata", error_description: "JSON erwartet" });
    }
    const uris: unknown = body?.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every((u) => typeof u === "string" && validRedirect(u))) {
      return sendJson(res, 400, { error: "invalid_redirect_uri", error_description: "https oder Loopback-Adressen erwartet" });
    }
    const data = this.opts.store.get();
    const clients = Object.values(data.clients).sort((a, b) => a.created - b.created);
    while (clients.length >= MAX_CLIENTS) delete data.clients[clients.shift()!.client_id];
    const client: Client = {
      client_id: token(16),
      client_name: typeof body.client_name === "string" ? body.client_name.slice(0, 100) : undefined,
      redirect_uris: uris as string[],
      created: this.now(),
    };
    data.clients[client.client_id] = client;
    this.opts.store.save();
    sendJson(res, 201, {
      client_id: client.client_id,
      client_id_issued_at: Math.floor(client.created / 1000),
      client_name: client.client_name,
      redirect_uris: client.redirect_uris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
  }

  // --- Anmeldung -----------------------------------------------------------

  private checkAuthorizeParams(p: Record<string, string>): { client: Client } | { error: string } {
    const client = this.opts.store.get().clients[p.client_id ?? ""];
    if (!client) return { error: "Unbekannte Anwendung. Bitte die Verbindung in Claude neu starten." };
    if (!p.redirect_uri || !redirectMatches(client.redirect_uris, p.redirect_uri)) return { error: "Ungültige Rücksprungadresse." };
    if (p.response_type !== "code") return { error: "Nicht unterstützter response_type." };
    if (!p.code_challenge || p.code_challenge_method !== "S256") return { error: "PKCE (S256) ist erforderlich." };
    return { client };
  }

  private authorizePage(res: ServerResponse, p: Record<string, string>, message?: string): void {
    const check = this.checkAuthorizeParams(p);
    if ("error" in check) {
      res.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end(page("Anmeldung nicht möglich", `<p>${escapeHtml(check.error)}</p>`));
      return;
    }
    const target = new URL(p.redirect_uri);
    const host = target.host;
    const hidden = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource"]
      .filter((k) => p[k] !== undefined)
      .map((k) => `<input type="hidden" name="${k}" value="${escapeHtml(p[k])}">`)
      .join("");
    const name = escapeHtml(check.client.client_name ?? "Eine Anwendung");
    res
      .writeHead(message ? 401 : 200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        // Chrome prüft form-action auch beim Redirect nach dem Absenden, daher muss das Ziel (z. B. claude.ai) erlaubt sein.
        "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${target.origin === "null" ? target.protocol : target.origin}`,
      })
      .end(
        page(
          "Zugriff auf die Heizung erlauben",
          `<p><b>${name}</b> möchte die Homematic IP HCU steuern.<br>Danach geht es zurück zu <b>${escapeHtml(host)}</b>.</p>
           ${message ? `<p class="err">${escapeHtml(message)}</p>` : ""}
           <form method="post" action="/authorize">${hidden}
             <label>PIN aus HCUweb (Plugin-Einstellungen)<br>
             <input name="pin" type="password" inputmode="numeric" autocomplete="one-time-code" autofocus required></label>
             <label>Name dieses Zugangs (optional)<br>
             <input name="device" type="text" maxlength="40" placeholder="z. B. Katrins iPhone" style="letter-spacing:normal;font-size:1.1rem"></label>
             <button type="submit">Erlauben</button>
           </form>`,
        ),
      );
  }

  private authorizeSubmit(res: ServerResponse, p: Record<string, string>): void {
    const check = this.checkAuthorizeParams(p);
    if ("error" in check) return this.authorizePage(res, p);
    if (this.now() < this.lockedUntil) return this.authorizePage(res, p, "Zu viele falsche Versuche. Bitte in 15 Minuten erneut versuchen.");
    if (!safeEqual((p.pin ?? "").trim(), this.opts.getPin())) {
      this.fails += 1;
      if (this.fails >= MAX_FAILS) {
        this.lockedUntil = this.now() + LOCK_MS;
        this.fails = 0;
      }
      return this.authorizePage(res, p, "PIN falsch.");
    }
    this.fails = 0;
    const code = token();
    const device = (p.device ?? "").trim().slice(0, 40) || check.client.client_name || "Unbenannt";
    this.codes.set(code, { clientId: check.client.client_id, device, redirectUri: p.redirect_uri, challenge: p.code_challenge, exp: this.now() + 5 * 60 * 1000 });
    const target = new URL(p.redirect_uri);
    target.searchParams.set("code", code);
    if (p.state) target.searchParams.set("state", p.state);
    res.writeHead(302, { location: target.toString(), "cache-control": "no-store" }).end();
  }

  // --- Tokens --------------------------------------------------------------

  private issue(clientId: string, device: string, since: number = this.now()): Record<string, unknown> {
    const accessTtl = this.opts.accessTtlSec ?? 3600;
    const refreshTtl = this.opts.refreshTtlSec ?? 90 * 24 * 3600;
    const access = token();
    const refresh = token();
    this.access.set(sha(access), { clientId, exp: this.now() + accessTtl * 1000, device });
    const data = this.opts.store.get();
    for (const [h, e] of Object.entries(data.refresh)) if (e.exp < this.now()) delete data.refresh[h];
    data.refresh[sha(refresh)] = { clientId, exp: this.now() + refreshTtl * 1000, device, since };
    this.opts.store.save();
    return { access_token: access, token_type: "Bearer", expires_in: accessTtl, refresh_token: refresh };
  }

  private tokenEndpoint(res: ServerResponse, p: Record<string, string>): void {
    const fail = (error: string, desc?: string) => sendJson(res, 400, { error, ...(desc ? { error_description: desc } : {}) });

    if (p.grant_type === "authorization_code") {
      const entry = this.codes.get(p.code ?? "");
      this.codes.delete(p.code ?? ""); // Codes gelten nur einmal
      if (!entry || entry.exp < this.now()) return fail("invalid_grant", "Code ungültig oder abgelaufen");
      if (p.client_id !== entry.clientId) return fail("invalid_grant", "Client passt nicht");
      if (p.redirect_uri !== entry.redirectUri) return fail("invalid_grant", "redirect_uri passt nicht");
      const verifier = p.code_verifier ?? "";
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      if (!verifier || !safeEqual(challenge, entry.challenge)) return fail("invalid_grant", "PKCE-Prüfung fehlgeschlagen");
      return sendJson(res, 200, this.issue(entry.clientId, entry.device));
    }

    if (p.grant_type === "refresh_token") {
      const data = this.opts.store.get();
      const h = sha(p.refresh_token ?? "");
      const entry = data.refresh[h];
      if (!entry || entry.exp < this.now() || (p.client_id && p.client_id !== entry.clientId)) {
        return fail("invalid_grant", "Refresh-Token ungültig");
      }
      delete data.refresh[h]; // Rotation: altes Token wird ungültig
      return sendJson(res, 200, this.issue(entry.clientId, entry.device ?? "Unbenannt", entry.since));
    }

    return fail("unsupported_grant_type");
  }

  /** Langlebiges Nur-Lese-Token für das Widget; ersetzt ein älteres desselben Geräts. */
  issueWidgetToken(clientId: string, device: string): string {
    const raw = token();
    const data = this.opts.store.get();
    const widget = Object.fromEntries(Object.entries(data.widget ?? {}).filter(([, w]) => !(w.device === device && w.clientId === clientId)));
    widget[sha(raw)] = { clientId, device, since: this.now() };
    this.opts.store.update({ widget } as Partial<OAuthData>);
    return raw;
  }

  /** Gerät zu einem Widget-Token, solange der Zugang (Refresh-Token) noch besteht. */
  widgetInfo(raw: string): { device: string } | null {
    const w = this.opts.store.get().widget?.[sha(raw)];
    if (!w) return null;
    const alive = Object.values(this.opts.store.get().refresh).some((e) => e.clientId === w.clientId && (e.device ?? "Unbenannt") === w.device && e.exp > this.now());
    return alive ? { device: w.device } : null;
  }

  /** Angemeldete Zugänge (ein Eintrag pro gültigem Refresh-Token). */
  listDevices(): Array<{ device: string; since: number }> {
    return Object.values(this.opts.store.get().refresh)
      .filter((e) => e.exp > this.now())
      .map((e) => ({ device: e.device ?? "Unbenannt", since: e.since ?? 0 }))
      .sort((a, b) => a.since - b.since);
  }

  /** Meldet alle Anwendungen ab (z. B. nach PIN-Wechsel). */
  revokeAll(): void {
    this.access.clear();
    this.codes.clear();
    this.opts.store.update({ refresh: {}, widget: {} } as Partial<OAuthData>);
  }
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><style>
body{font-family:system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;color:#1f2328}
input{font-size:1.4rem;padding:.4rem;width:100%;box-sizing:border-box;margin:.4rem 0 1rem;letter-spacing:.2em}
button{font-size:1.1rem;padding:.6rem 1.2rem}.err{color:#b42318}</style></head>
<body><h1>${escapeHtml(title)}</h1>${body}</body></html>`;
}
