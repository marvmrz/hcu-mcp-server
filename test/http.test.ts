import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { startHttpServer } from "../src/mcp/http.js";

const SECRET = "s3cret-s3cret-s3cret-s3cret";
let server: Server;
let base: string;

const init = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
};
const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };

beforeAll(async () => {
  server = await startHttpServer({
    port: 0,
    host: "127.0.0.1",
    secret: SECRET,
    createServer: () => new McpServer({ name: "t", version: "0" }),
    health: () => ({ ok: true }),
    log: () => {},
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe("HTTP-Zugang", () => {
  it("lehnt Anfragen ohne Schlüssel ab", async () => {
    const res = await fetch(`${base}/mcp`, { method: "POST", headers, body: JSON.stringify(init) });
    expect(res.status).toBe(401);
  });

  it("akzeptiert Bearer-Token", async () => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...headers, authorization: `Bearer ${SECRET}` },
      body: JSON.stringify(init),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).result.serverInfo.name).toBe("t");
  });

  it("akzeptiert den Schlüssel im Pfad", async () => {
    const res = await fetch(`${base}/mcp/${SECRET}`, { method: "POST", headers, body: JSON.stringify(init) });
    expect(res.status).toBe(200);
  });

  it("lehnt falsche Schlüssel im Pfad ab", async () => {
    const res = await fetch(`${base}/mcp/falsch`, { method: "POST", headers, body: JSON.stringify(init) });
    expect(res.status).toBe(401);
  });

  it("liefert /health ohne Schlüssel", async () => {
    const res = await fetch(`${base}/health`);
    expect(await res.json()).toEqual({ ok: true });
  });
});
