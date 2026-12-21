import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { startHttpServer } from "../src/mcp/http.js";
import { OAuthServer, redirectMatches, type OAuthData } from "../src/oauth.js";
import { JsonStore } from "../src/store.js";

const PIN = "12345678";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
let server: Server;
let base: string;
let oauth: OAuthServer;
let now = Date.now();

const mcpInit = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
};
const mcpHeaders = { "content-type": "application/json", accept: "application/json, text/event-stream" };

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "oauth-"));
  oauth = new OAuthServer({
    store: new JsonStore<OAuthData>(join(dir, "oauth.json"), { clients: {}, refresh: {} }),
    getPin: () => PIN,
    now: () => now,
  });
  server = await startHttpServer({
    port: 0,
    host: "127.0.0.1",
    secret: "lokaler-schluessel-lokaler-schluessel",
    oauth,
    createServer: () => new McpServer({ name: "t", version: "0" }),
    health: () => ({ ok: true }),
    log: () => {},
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  now = Date.now();
});

async function register(): Promise<string> {
  const res = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT] }),
  });
  expect(res.status).toBe(201);
  return (await res.json()).client_id;
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function authParams(clientId: string, challenge: string) {
  return {
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
  };
}

async function submitPin(params: Record<string, string>, pin: string) {
  return fetch(`${base}/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...params, pin }),
    redirect: "manual",
  });
}

async function token(body: Record<string, string>) {
  return fetch(`${base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
  });
}

async function login() {
  const clientId = await register();
  const { verifier, challenge } = pkce();
  const res = await submitPin(authParams(clientId, challenge), PIN);
  const code = new URL(res.headers.get("location")!).searchParams.get("code")!;
  const tok = await (await token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier })).json();
  return { clientId, tok };
}

describe("OAuth-Metadaten", () => {
  it("antwortet ohne Token mit 401 und Verweis auf die Metadaten", async () => {
    const res = await fetch(`${base}/mcp`, { method: "POST", headers: mcpHeaders, body: JSON.stringify(mcpInit) });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(`${base}/.well-known/oauth-protected-resource`);
  });

  it("liefert Resource- und Server-Metadaten", async () => {
    const pr = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
    expect(pr).toMatchObject({ resource: `${base}/mcp`, authorization_servers: [base] });
    const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
    expect(as.registration_endpoint).toBe(`${base}/register`);
  });

  it("nutzt X-Forwarded-Header hinter Cloudflare", async () => {
    const pr = await (
      await fetch(`${base}/.well-known/oauth-protected-resource`, {
        headers: { "x-forwarded-proto": "https", "x-forwarded-host": "hcu.example.de" },
      })
    ).json();
    expect(pr.resource).toBe("https://hcu.example.de/mcp");
  });
});

describe("Anmeldung", () => {
  it("lehnt unsichere Rücksprungadressen ab", async () => {
    const res = await fetch(`${base}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["http://evil.example/cb"] }),
    });
    expect(res.status).toBe(400);
  });

  it("erlaubt das private App-Schema der iOS-App, aber keine einfachen Schemata", async () => {
    const ok = await fetch(`${base}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "iPhone Katrin", redirect_uris: ["dev.marvinmerz.heizung:/oauth"] }),
    });
    expect(ok.status).toBe(201);
    const bad = await fetch(`${base}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["javascript:alert(1)"] }),
    });
    expect(bad.status).toBe(400);
  });

  it("zeigt die PIN-Seite mit dem Ziel der Weiterleitung", async () => {
    const clientId = await register();
    const res = await fetch(`${base}/authorize?${new URLSearchParams(authParams(clientId, pkce().challenge))}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("claude.ai");
    expect(html).toContain('name="pin"');
    // Ohne das Ziel in form-action blockiert Chrome die Weiterleitung nach dem Absenden.
    expect(res.headers.get("content-security-policy")).toContain("form-action 'self' https://claude.ai");
  });

  it("vollständiger Ablauf: PIN, Code, Token, MCP-Zugriff, Refresh", async () => {
    const clientId = await register();
    const { verifier, challenge } = pkce();
    const params = authParams(clientId, challenge);

    expect((await submitPin(params, "00000000")).status).toBe(401);

    const ok = await submitPin(params, PIN);
    expect(ok.status).toBe(302);
    const loc = new URL(ok.headers.get("location")!);
    expect(loc.origin + loc.pathname).toBe(REDIRECT);
    expect(loc.searchParams.get("state")).toBe("xyz");
    const code = loc.searchParams.get("code")!;

    // falscher Verifier
    const bad = await token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: "falsch" });
    expect(bad.status).toBe(400);
    // Code ist nach einem Versuch verbraucht
    const reused = await token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier });
    expect((await reused.json()).error).toBe("invalid_grant");

    const { tok } = await login();
    expect(tok.token_type).toBe("Bearer");

    const mcp = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...mcpHeaders, authorization: `Bearer ${tok.access_token}` },
      body: JSON.stringify(mcpInit),
    });
    expect(mcp.status).toBe(200);

    const r1 = await (await token({ grant_type: "refresh_token", refresh_token: tok.refresh_token })).json();
    expect(r1.access_token).toBeTruthy();
    const r2 = await token({ grant_type: "refresh_token", refresh_token: tok.refresh_token });
    expect((await r2.json()).error).toBe("invalid_grant"); // altes Refresh-Token ist ungültig
  });

  it("Access-Tokens laufen ab", async () => {
    const { tok } = await login();
    now += 2 * 3600 * 1000;
    expect(oauth.verifyAccessToken(tok.access_token)).toBe(false);
  });

  it("revokeAll meldet alle ab", async () => {
    const { tok } = await login();
    oauth.revokeAll();
    expect(oauth.verifyAccessToken(tok.access_token)).toBe(false);
    const r = await token({ grant_type: "refresh_token", refresh_token: tok.refresh_token });
    expect(r.status).toBe(400);
  });

  it("Widget-Token: ersetzt das alte, überlebt Refresh, endet mit dem Zugang", async () => {
    const { clientId, tok } = await login();
    const info = oauth.accessInfo(tok.access_token)!;
    const w1 = oauth.issueWidgetToken(info.clientId, info.device);
    expect(oauth.widgetInfo(w1)?.device).toBe(info.device);
    const w2 = oauth.issueWidgetToken(info.clientId, info.device);
    expect(oauth.widgetInfo(w1)).toBeNull();
    expect(oauth.widgetInfo(w2)).not.toBeNull();
    await token({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: clientId });
    expect(oauth.widgetInfo(w2)).not.toBeNull();
    expect(oauth.verifyAccessToken(w2)).toBe(false); // kein normales Token
    oauth.revokeAll();
    expect(oauth.widgetInfo(w2)).toBeNull();
  });

  it("merkt sich den Namen des Zugangs über Refreshs hinweg", async () => {
    oauth.revokeAll();
    const clientId = await register();
    const { verifier, challenge } = pkce();
    const res = await fetch(`${base}/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...authParams(clientId, challenge), pin: PIN, device: "Katrins iPhone" }),
      redirect: "manual",
    });
    const code = new URL(res.headers.get("location")!).searchParams.get("code")!;
    const tok = await (await token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier })).json();
    await token({ grant_type: "refresh_token", refresh_token: tok.refresh_token });
    expect(oauth.listDevices().map((d) => d.device)).toEqual(["Katrins iPhone"]);
  });
  it("sperrt nach 5 falschen PINs", async () => {
    const clientId = await register();
    const params = authParams(clientId, pkce().challenge);
    for (let i = 0; i < 5; i++) await submitPin(params, "99999999");
    const res = await submitPin(params, PIN);
    expect(res.status).toBe(401);
    expect(await res.text()).toContain("Zu viele falsche Versuche");
    now += 16 * 60 * 1000;
    expect((await submitPin(params, PIN)).status).toBe(302);
  });

});

describe("redirectMatches", () => {
  it("ignoriert bei Loopback den Port", () => {
    expect(redirectMatches(["http://localhost/callback"], "http://localhost:3118/callback")).toBe(true);
    expect(redirectMatches(["http://localhost/callback"], "http://localhost:3118/other")).toBe(false);
    expect(redirectMatches([REDIRECT], "https://claude.ai/api/mcp/auth_callback2")).toBe(false);
  });
});
