import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { HcuClient } from "../src/hcu/client.js";
import { startHttpServer } from "../src/mcp/http.js";
import { createApi } from "../src/api.js";
import { JsonStore } from "../src/store.js";
import { DEFAULT_SCHEDULE, Scheduler, type ScheduleData } from "../src/schedule.js";
import { AiManager, DEFAULT_AI, History, type AiData, type HistoryData } from "../src/ai-manager.js";
import { DEFAULT_PRESENCE, Presence, type PresenceData } from "../src/presence.js";
import { startFakeHcu, PLUGIN_ID, ROOM_ID, TOKEN, type FakeHcu } from "./fake-hcu.js";

const SECRET = "api-schluessel-api-schluessel-api";
let fake: FakeHcu;
let hcu: HcuClient;
let server: Server;
let base: string;
let presence: Presence;
let scheduler: Scheduler;
let now = Date.now();

const get = async (path: string, auth = true) => {
  const res = await fetch(`${base}${path}`, { headers: auth ? { authorization: `Bearer ${SECRET}` } : {} });
  return { status: res.status, body: (await res.json()) as any };
};
const send = async (method: string, path: string, body: unknown) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
};

beforeEach(async () => {
  now = new Date("2026-12-21T17:00:00Z").getTime(); // Montag 18:00 Berlin
  fake = await startFakeHcu();
  hcu = new HcuClient({ url: fake.url, authToken: TOKEN, pluginId: PLUGIN_ID, log: () => {} });
  hcu.start();
  await hcu.waitUntilReady(5000);
  const dir = mkdtempSync(join(tmpdir(), "api-"));
  presence = new Presence(new JsonStore<PresenceData>(join(dir, "p.json"), DEFAULT_PRESENCE), () => now);
  scheduler = new Scheduler({
    store: new JsonStore<ScheduleData>(join(dir, "s.json"), DEFAULT_SCHEDULE),
    getState: () => hcu.state,
    setTemperature: async (groupId, t) => {
      await hcu.systemRequest("/hmip/group/heating/setSetPointTemperature", { groupId, setPointTemperature: t });
    },
    setback: () => presence.setback(),
    now: () => new Date(now),
    log: () => {},
  });
  scheduler.setRoom("Wohnzimmer", { base: 19, periods: [{ days: "werktags", from: "16:00", to: "22:00", temperature: 21 }] });
  const ai = new AiManager({
    store: new JsonStore<AiData>(join(dir, "ai.json"), DEFAULT_AI),
    history: new History(new JsonStore<HistoryData>(join(dir, "h.json"), { samples: [] })),
    scheduler,
    getState: () => hcu.state,
    getApiKey: () => "",
    now: () => now,
    log: () => {},
  });
  server = await startHttpServer({
    port: 0,
    host: "127.0.0.1",
    secret: SECRET,
    createServer: () => new McpServer({ name: "t", version: "0" }),
    api: createApi({ hcu, scheduler, ai, presence }),
    health: () => ({ ok: true }),
    log: () => {},
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await hcu.stop();
  await fake.close();
});

describe("App-API", () => {
  it("verlangt Anmeldung", async () => {
    const r = await get("/api/v1/home", false);
    expect(r.status).toBe(401);
    expect(r.body.error).toMatch(/anmelden/);
  });

  it("liefert das Zuhause als JSON", async () => {
    const r = await get("/api/v1/home");
    expect(r.status).toBe(200);
    const wz = r.body.rooms.find((x: any) => x.id === ROOM_ID);
    expect(wz.name).toBe("Wohnzimmer");
    expect(typeof wz.actual).toBe("number");
    expect(["auto", "manual"]).toContain(wz.mode);
    expect(r.body.me.device).toBe("Heimnetz");
    expect(r.body.ai.enabled).toBe(false);
    expect(r.body.eco.active).toBe(false);
  });

  it("liefert Raum mit heutigem Plan", async () => {
    const r = await get(`/api/v1/rooms/${ROOM_ID}`);
    expect(r.body.today).toEqual([
      { from: "00:00", to: "16:00", temp: 19 },
      { from: "16:00", to: "22:00", temp: 21 },
      { from: "22:00", to: "00:00", temp: 19 },
    ]);
    expect((await get("/api/v1/rooms/gibtsnicht")).status).toBe(404);
  });

  it("liefert Verlauf mit Regelgüte", async () => {
    const r = await get(`/api/v1/rooms/${ROOM_ID}/history?hours=24`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ hours: 24, points: [], verdict: null });
    expect(r.body.stats).toHaveProperty("inBand");
  });

  it("liefert Widget-Daten", async () => {
    const r = await get("/api/v1/widget");
    expect(r.status).toBe(200);
    expect(r.body.rooms.length).toBeGreaterThan(0);
    expect(r.body).toHaveProperty("mode.vacation");
    expect(r.body.presence).toHaveProperty("total");
  });

  it("liefert Wetter", async () => {
    const r = await get("/api/v1/weather");
    expect(r.status).toBe(200);
    expect(r.body).toHaveProperty("current");
    expect(Array.isArray(r.body.history)).toBe(true);
  });

  it("setzt Temperatur und geht zurück auf den Plan", async () => {
    const r = await send("POST", `/api/v1/rooms/${ROOM_ID}/target`, { temperature: 22.5 });
    expect(r.status).toBe(200);
    expect(fake.requests.some((q) => q.path.endsWith("setSetPointTemperature") && q.body.setPointTemperature === 22.5)).toBe(true);
    const a = await send("POST", `/api/v1/rooms/${ROOM_ID}/auto`, {});
    expect(a.status).toBe(200);
  });

  it("meldet Fehler lesbar", async () => {
    const r = await send("POST", `/api/v1/rooms/${ROOM_ID}/target`, { temperature: "warm" });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/Temperatur/);
    expect((await send("POST", "/api/v1/home/vacation", { active: true, until: "morgen" })).body.error).toMatch(/Enddatum/);
    expect((await send("POST", "/api/v1/chat", { messages: [{ role: "user", text: "Hi" }] })).body.error).toMatch(/API-Schlüssel/);
  });

  it("Anwesenheit: alle weg -> nach Wartezeit Absenkung", async () => {
    expect((await send("POST", "/api/v1/presence", { state: "away" })).body.setback).toBe(0);
    now += 121 * 60_000;
    expect(presence.setback()).toBe(1.5);
    expect((await send("POST", "/api/v1/presence", { state: "approaching" })).body.setback).toBe(0);
    const s = await send("PUT", "/api/v1/presence/settings", { dropC: 2 });
    expect(s.body).toEqual({ dropC: 2, waitMin: 120, preheatKm: 20 });
    expect((await send("PUT", "/api/v1/presence/settings", { dropC: 9 })).body.error).toMatch(/Absenkung/);
  });

  it("KI-Seite mit Grenzen und nächsten Wechseln", async () => {
    const r = await get("/api/v1/ai");
    expect(r.body.limits).toEqual({ min: 16, max: 23, maxStep: 1 });
    expect(r.body.next.some((n: any) => n.room === "Wohnzimmer" && n.temperature === 19)).toBe(true);
    const e = await send("POST", "/api/v1/ai/enabled", { enabled: true });
    expect(e.body.enabled).toBe(true);
  });
});

describe("Urlaub/Eco", () => {
  it("erkennt Urlaub mit Ende in Ortszeit", async () => {
    const { absenceOverride } = await import("../src/heating.js");
    const st = {
      home: { vacationMode: { vacationModeActive: true, setPointTemperature: 17 }, functionalHomes: { INDOOR_CLIMATE: { absenceType: "VACATION", absenceEndTime: "2026_12_28 08:00", ecoTemperature: 17 } } },
      devices: {},
      groups: {},
    } as any;
    expect(absenceOverride(st)).toEqual({ mode: "vacation", temp: 17, until: "2026-12-28T07:00:00.000Z" });
    st.home.vacationMode.vacationModeActive = false;
    st.home.functionalHomes.INDOOR_CLIMATE = { absenceType: "PERMANENT", absenceEndTime: "2100_12_31 23:59", ecoTemperature: 17 };
    expect(absenceOverride(st)).toEqual({ mode: "eco", temp: 17, until: null });
    st.home.functionalHomes.INDOOR_CLIMATE.absenceType = "NOT_ABSENT";
    expect(absenceOverride(st)).toBeNull();
  });
});
