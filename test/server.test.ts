import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { HcuClient } from "../src/hcu/client.js";
import { registerTools, isPathAllowed } from "../src/mcp/tools.js";
import { toHcuTime } from "../src/heating.js";
import { startFakeHcu, PLUGIN_ID, ROOM_ID, TOKEN, type FakeHcu } from "./fake-hcu.js";

let fake: FakeHcu;
let hcu: HcuClient;
let client: Client;

async function call(name: string, args: Record<string, unknown> = {}) {
  const res: any = await client.callTool({ name, arguments: args });
  return { text: res.content.map((c: any) => c.text).join("\n") as string, isError: !!res.isError };
}

beforeEach(async () => {
  fake = await startFakeHcu();
  hcu = new HcuClient({ url: fake.url, authToken: TOKEN, pluginId: PLUGIN_ID, log: () => {} });
  hcu.start();
  await hcu.waitUntilReady(5000);
  const server = new McpServer({ name: "test", version: "0" });
  registerTools(server, hcu);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  client = new Client({ name: "test-client", version: "0" });
  await client.connect(b);
});

afterEach(async () => {
  await client.close();
  await hcu.stop();
  await fake.close();
});

describe("Verbindung", () => {
  it("meldet sich als READY und lädt den Systemzustand", () => {
    const state = fake.messages.find((m) => m.type === "PLUGIN_STATE_RESPONSE");
    expect(state.body.pluginReadinessStatus).toBe("READY");
    expect(fake.requests[0].path).toBe("/hmip/home/getSystemState");
    expect(Object.keys(hcu.state.groups)).toContain(ROOM_ID);
  });

  it("übernimmt Events in den Zustand", async () => {
    const group = { ...hcu.state.groups[ROOM_ID], setPointTemperature: 23.5 };
    fake.pushEvent({ "0": { pushEventType: "GROUP_CHANGED", group } });
    await new Promise((r) => hcu.once("event", r));
    expect(hcu.state.groups[ROOM_ID].setPointTemperature).toBe(23.5);
  });

  it("verbindet sich nach einem Abbruch neu und lädt den Zustand neu", async () => {
    fake.dropConnections();
    await new Promise((r) => hcu.once("disconnected", r));
    await hcu.waitUntilReady(5000);
    expect(fake.requests.filter((r) => r.path === "/hmip/home/getSystemState").length).toBe(2);
  });
});

describe("Heizungs-Werkzeuge", () => {
  it("listet alle Werkzeuge", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["heating_overview", "heating_set_temperature", "heating_eco_mode", "hcu_request"]),
    );
  });

  it("zeigt die Übersicht mit Werten aus Gruppe und Geräten", async () => {
    const { text } = await call("heating_overview");
    expect(text).toContain("Wohnzimmer: ist 20,6 °C, soll 21 °C");
    expect(text).toContain("Ventil 42 %");
    expect(text).toContain("Heizung an");
    expect(text).toContain("Profil Standard");
    expect(text).toContain("Bad");
    expect(text).toContain("Abwesenheit/Urlaub: keiner");
  });

  it("zeigt Thermostate ohne Heizungsgruppe lesend an und lehnt Steuern verständlich ab", async () => {
    const { text } = await call("heating_overview");
    expect(text).toContain("Büro: ist 22,3 °C, soll 20 °C");
    expect(text).toContain("Ventil 100 %");
    expect(text).toContain("CO₂ 695 ppm");
    expect(text).toContain("ohne Heizungsgruppe");
    const before = fake.requests.length;
    const r = await call("heating_set_temperature", { room: "Büro", temperature: 21 });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("noch keine Heizungsgruppe");
    expect(fake.requests.length).toBe(before);
  });

  it("findet Räume auch über Teilnamen und liefert Details", async () => {
    const { text } = await call("heating_room_details", { room: "wohn" });
    const room = JSON.parse(text);
    expect(room.id).toBe(ROOM_ID);
    expect(room.devices).toHaveLength(2);
    expect(room.devices.find((d: any) => d.id === "WTH1").lowBattery).toBe(true);
    expect(room.profiles.map((p: any) => p.name)).toEqual(["Standard", "Homeoffice"]);
  });

  it("setzt die Temperatur gerundet auf 0,5 °C", async () => {
    const { text, isError } = await call("heating_set_temperature", { room: "Wohnzimmer", temperature: 21.3 });
    expect(isError).toBe(false);
    expect(text).toContain("21,5 °C");
    expect(fake.requests.at(-1)).toEqual({
      path: "/hmip/group/heating/setSetPointTemperature",
      body: { groupId: ROOM_ID, setPointTemperature: 21.5 },
    });
  });

  it("meldet unbekannte Räume verständlich", async () => {
    const { text, isError } = await call("heating_set_temperature", { room: "Küche", temperature: 20 });
    expect(isError).toBe(true);
    expect(text).toContain("Vorhandene Räume: Bad, Büro, Wohnzimmer");
  });

  it("wählt ein Profil über den Namen", async () => {
    await call("heating_set_profile", { room: "Wohnzimmer", profile: "homeoffice" });
    expect(fake.requests.at(-1)).toEqual({
      path: "/hmip/group/heating/setActiveProfile",
      body: { groupId: ROOM_ID, profileIndex: "PROFILE_2" },
    });
  });

  it("schaltet Modus und Boost", async () => {
    await call("heating_set_mode", { room: "Bad", mode: "AUTOMATIC" });
    expect(fake.requests.at(-1)?.body).toEqual({ groupId: "group-bad", controlMode: "AUTOMATIC" });
    await call("heating_boost", { room: "Bad", on: true });
    expect(fake.requests.at(-1)).toEqual({ path: "/hmip/group/heating/setBoost", body: { groupId: "group-bad", boost: true } });
  });

  it("wählt den passenden Eco-Aufruf", async () => {
    await call("heating_eco_mode", { on: true });
    expect(fake.requests.at(-1)?.path).toBe("/hmip/home/heating/activateAbsencePermanent");
    await call("heating_eco_mode", { on: true, minutes: 90 });
    expect(fake.requests.at(-1)).toEqual({ path: "/hmip/home/heating/activateAbsenceWithDuration", body: { duration: 90 } });
    await call("heating_eco_mode", { on: true, end_time: "2026-12-24 18:00" });
    expect(fake.requests.at(-1)).toEqual({ path: "/hmip/home/heating/activateAbsenceWithPeriod", body: { endTime: "2026_12_24 18:00" } });
    await call("heating_eco_mode", { on: false });
    expect(fake.requests.at(-1)?.path).toBe("/hmip/home/heating/deactivateAbsence");
  });

  it("aktiviert den Urlaubsmodus", async () => {
    await call("heating_vacation_mode", { on: true, temperature: 16, end_time: "03.01.2027 12:00" });
    expect(fake.requests.at(-1)).toEqual({
      path: "/hmip/home/heating/activateVacation",
      body: { temperature: 16, endTime: "2027_01_03 12:00" },
    });
  });

  it("gibt Fehlercodes der HCU weiter", async () => {
    fake.failNext("/hmip/group/heating/setBoost", "NOT_ALLOWED_DURING_AP_EXCHANGE");
    const { text, isError } = await call("heating_boost", { room: "Bad" });
    expect(isError).toBe(true);
    expect(text).toContain("NOT_ALLOWED_DURING_AP_EXCHANGE");
  });
});

describe("hcu_request", () => {
  it("erlaubt Gerätebefehle und sperrt Sicherheitsfunktionen", async () => {
    const ok = await call("hcu_request", {
      path: "/hmip/device/control/setSwitchState",
      body: { deviceId: "X", channelIndex: 1, on: true },
    });
    expect(ok.isError).toBe(false);
    const blocked = await call("hcu_request", { path: "/hmip/home/security/setZonesActivation", body: {} });
    expect(blocked.isError).toBe(true);
  });

  it("prüft Pfade", () => {
    expect(isPathAllowed("/hmip/device/control/setLockState", false)).toBe(false);
    expect(isPathAllowed("/hmip/device/control/setLockState", true)).toBe(true);
    expect(isPathAllowed("/hmip/auth/requestConnectApiAuthToken", true)).toBe(false);
    expect(isPathAllowed("/hmip/group/heating/../../auth/x", true)).toBe(false);
  });
});

describe("Zeitformat", () => {
  it("wandelt gängige Formate um", () => {
    expect(toHcuTime("2026-12-24T18:30")).toBe("2026_12_24 18:30");
    expect(toHcuTime("1.2.2027 7:05")).toBe("2027_02_01 07:05");
    expect(() => toHcuTime("morgen")).toThrow();
  });
});
