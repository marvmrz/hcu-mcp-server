/**
 * Simulierte HCU für Tests: ein WebSocket-Server, der sich wie die Connect API verhält.
 * Der Systemzustand ist an die Doku und die Felder der HA-Integration angelehnt, keine echte Aufzeichnung.
 */
import { WebSocketServer, type WebSocket } from "ws";
import type { AddressInfo } from "node:net";

export const TOKEN = "TESTTOKEN";
export const PLUGIN_ID = "io.github.marvmrz.hcu-mcp";
export const ROOM_ID = "group-wohnzimmer";

export function fixtureState() {
  return {
    devices: {
      WGTC1: {
        id: "WGTC1",
        type: "WALL_MOUNTED_GLASS_THERMOSTAT_CARBON",
        modelType: "HmIP-WGTC",
        label: "Glas-Wandthermostat mit CO₂ Sensor",
        functionalChannels: {
          "0": { functionalChannelType: "DEVICE_OPERATIONLOCK", unreach: false, lowBat: null },
          "3": { functionalChannelType: "WALL_MOUNTED_THERMOSTAT_WITH_CARBON_CHANNEL", actualTemperature: 22.3, setPointTemperature: 20, humidity: 48, carbonDioxideConcentration: 695 },
          "4": { functionalChannelType: "INTERNAL_SWITCH_CHANNEL", heatingValveType: "NORMALLY_CLOSE", valvePosition: 1 },
        },
      },
      TRV1: {
        id: "TRV1",
        type: "HEATING_THERMOSTAT_EVO",
        modelType: "HmIP-eTRV-E",
        label: "Heizkörper Fenster",
        functionalChannels: {
          "0": { functionalChannelType: "DEVICE_OPERATIONLOCK", unreach: false, lowBat: false },
          "1": { functionalChannelType: "HEATING_THERMOSTAT_CHANNEL", valvePosition: 0.42, valveActualTemperature: 20.1 },
        },
      },
      WTH1: {
        id: "WTH1",
        type: "WALL_MOUNTED_THERMOSTAT_PRO",
        modelType: "HmIP-WTH-2",
        label: "Wandthermostat",
        functionalChannels: {
          "0": { functionalChannelType: "DEVICE_OPERATIONLOCK", unreach: false, lowBat: true },
          "1": { functionalChannelType: "WALL_MOUNTED_THERMOSTAT_PRO_CHANNEL", actualTemperature: 20.6, humidity: 48 },
        },
      },
      WGT1: {
        id: "WGT1",
        type: "WALL_MOUNTED_GLASS_THERMOSTAT",
        modelType: "HmIP-WGT",
        label: "Glasthermostat Bad",
        functionalChannels: {
          "0": { functionalChannelType: "DEVICE_BASE", unreach: false },
          "1": { functionalChannelType: "WALL_MOUNTED_THERMOSTAT_PRO_CHANNEL", actualTemperature: 21.4, humidity: 61 },
        },
      },
      MMR1: {
        id: "MMR1",
        type: "MOUNTING_MODULE_RELAY",
        modelType: "HmIP-MMR",
        label: "Relais Bad",
        functionalChannels: {
          "0": { functionalChannelType: "DEVICE_BASE", unreach: false },
          "1": { functionalChannelType: "SWITCH_CHANNEL", on: true },
        },
      },
    },
    groups: {
      [ROOM_ID]: {
        id: ROOM_ID,
        type: "HEATING",
        label: "Wohnzimmer",
        actualTemperature: 20.6,
        setPointTemperature: 21.0,
        humidity: 48,
        windowState: "CLOSED",
        controlMode: "AUTOMATIC",
        boostMode: false,
        partyMode: false,
        minTemperature: 5.0,
        maxTemperature: 30.0,
        activeProfile: "PROFILE_1",
        profiles: {
          PROFILE_1: { index: "PROFILE_1", name: "", enabled: true, visible: true },
          PROFILE_2: { index: "PROFILE_2", name: "Homeoffice", enabled: true, visible: true },
          PROFILE_3: { index: "PROFILE_3", name: "", enabled: false, visible: false },
        },
        channels: [
          { deviceId: "TRV1", channelIndex: 1 },
          { deviceId: "WTH1", channelIndex: 1 },
        ],
      },
      "group-bad": {
        id: "group-bad",
        type: "HEATING",
        label: "Bad",
        setPointTemperature: 22.0,
        controlMode: "MANUAL",
        minTemperature: 5.0,
        maxTemperature: 30.0,
        profiles: {},
        channels: [
          { deviceId: "WGT1", channelIndex: 1 },
          { deviceId: "MMR1", channelIndex: 1 },
        ],
      },
      "meta-buero": {
        id: "meta-buero",
        type: "META",
        label: "Büro ",
        channels: [{ deviceId: "WGTC1", channelIndex: 0 }],
      },
      "meta-wohnzimmer": {
        id: "meta-wohnzimmer",
        type: "META",
        label: "Wohnzimmer",
        channels: [
          { deviceId: "TRV1", channelIndex: 0 },
          { deviceId: "WTH1", channelIndex: 0 },
        ],
      },
    },
    clients: {},
    home: {
      id: "home",
      timeZoneId: "Europe/Berlin",
      functionalHomes: { INDOOR_CLIMATE: { absenceType: "NOT_ABSENT", ecoTemperature: 17.0 } },
    },
  };
}

export interface FakeHcu {
  url: string;
  requests: Array<{ path: string; body: any }>;
  messages: any[];
  /** Antwortcode für den nächsten Request auf diesem Pfad überschreiben. */
  failNext: (path: string, errorCode: string) => void;
  pushEvent: (events: Record<string, any>) => void;
  dropConnections: () => void;
  close: () => Promise<void>;
}

export async function startFakeHcu(): Promise<FakeHcu> {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.once("listening", r));
  const port = (wss.address() as AddressInfo).port;
  const sockets = new Set<WebSocket>();
  const requests: FakeHcu["requests"] = [];
  const messages: any[] = [];
  const failures = new Map<string, string>();

  wss.on("connection", (ws, req) => {
    if (req.headers.authtoken !== TOKEN || req.headers["plugin-id"] !== PLUGIN_ID) {
      ws.close(1008, "unauthorized");
      return;
    }
    sockets.add(ws);
    ws.on("close", () => sockets.delete(ws));
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString());
      messages.push(msg);
      if (msg.type !== "HMIP_SYSTEM_REQUEST") return;
      const { path, body } = msg.body;
      requests.push({ path, body });
      const reply = (b: any) => ws.send(JSON.stringify({ id: msg.id, pluginId: PLUGIN_ID, type: "HMIP_SYSTEM_RESPONSE", body: b }));
      const fail = failures.get(path);
      if (fail) {
        failures.delete(path);
        return reply({ code: 400, body: { errorCode: fail } });
      }
      if (path === "/hmip/home/getSystemState") return reply({ code: 200, body: fixtureState() });
      reply({ code: 200 });
    });
  });

  return {
    url: `ws://127.0.0.1:${port}`,
    requests,
    messages,
    failNext: (path, code) => failures.set(path, code),
    pushEvent: (events) => {
      const msg = JSON.stringify({
        id: "evt",
        pluginId: PLUGIN_ID,
        type: "HMIP_SYSTEM_EVENT",
        body: { eventTransaction: { events, timestamp: Date.now() } },
      });
      sockets.forEach((s) => s.send(msg));
    },
    dropConnections: () => sockets.forEach((s) => s.terminate()),
    close: () =>
      new Promise((r) => {
        sockets.forEach((s) => s.terminate());
        wss.close(() => r());
      }),
  };
}
