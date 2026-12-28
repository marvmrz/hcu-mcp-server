#!/usr/bin/env node
import { estimateCooling, isFloorComfortRoom, stopEarlyFromCooling } from "./regulation.js";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, loadSettings } from "./config.js";
import { HcuClient } from "./hcu/client.js";
import { registerTools } from "./mcp/tools.js";
import { startHttpServer } from "./mcp/http.js";
import { OAuthServer, type OAuthData } from "./oauth.js";
import { JsonStore } from "./store.js";
import { TunnelManager } from "./tunnel.js";
import { applyConfigUpdate, configTemplate } from "./plugin-config.js";
import { DEFAULT_SCHEDULE, Scheduler, type ScheduleData } from "./schedule.js";
import { Updater } from "./update/updater.js";
import { DEFAULT_PRESENCE, Presence, type PresenceData } from "./presence.js";
import { createApi } from "./api.js";
import { DEFAULT_DISPLAYS, DisplayScheduler, type DisplayData } from "./displays.js";
import { HeatingService, findRoom } from "./heating.js";
import { AiManager, DEFAULT_AI, History, type AiData, type HistoryData, type Sample } from "./ai-manager.js";

export const VERSION = "0.8.4";
/** Version des Plugin-Images (vom Loader gesetzt); ohne Loader gleich der App-Version */
const IMAGE_VERSION = process.env.HCU_IMAGE_VERSION ?? VERSION;

function aiHealth(ai: AiManager) {
  const last = ai.data.log.at(-1);
  return {
    enabled: ai.data.enabled,
    key: ai.hasKey,
    lastRun: last ? { at: last.at, ok: !last.error, changes: last.changes.length } : null,
  };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const settings = loadSettings(config.dataDir);
  const tunnel = new TunnelManager();
  const oauth = new OAuthServer({
    store: new JsonStore<OAuthData>(join(config.dataDir, "oauth.json"), { clients: {}, refresh: {} }),
    getPin: () => settings.get().pin,
    publicUrl: () => settings.get().publicUrl || null,
  });

  const hcu = new HcuClient({
    url: config.hcuUrl,
    authToken: config.authToken,
    pluginId: config.pluginId,
    friendlyName: { de: "Claude MCP (Heizung)", en: "Claude MCP (heating)" },
    configTemplate: () => configTemplate(settings, tunnel, config.port, oauth.listDevices(), ai, updater, { app: VERSION, image: IMAGE_VERSION }),
    onConfigUpdate: (props) => applyConfigUpdate(props, settings, tunnel, () => oauth.revokeAll(), ai, updater),
  });
  hcu.start();

  const heatingService = new HeatingService(hcu);
  const findRoomName = (q: string) => findRoom(hcu.state, q);
  const presence = new Presence(new JsonStore<PresenceData>(join(config.dataDir, "presence.json"), DEFAULT_PRESENCE));
  // eslint-disable-next-line prefer-const
  let coolingSamples: () => Sample[] = () => [];
  const scheduler = new Scheduler({
    setback: () => presence.setback(),
    stopEarly: (room) => (isFloorComfortRoom(room) ? 0 : stopEarlyFromCooling(estimateCooling(coolingSamples(), room).ratePerHour)),
    store: new JsonStore<ScheduleData>(join(config.dataDir, "schedule.json"), DEFAULT_SCHEDULE),
    getState: () => (hcu.isReady ? hcu.state : null),
    setTemperature: async (groupId, t) => {
      await hcu.systemRequest("/hmip/group/heating/setSetPointTemperature", { groupId, setPointTemperature: t });
    },
    timeZone: process.env.HCU_TIMEZONE ?? "Europe/Berlin",
  });
  scheduler.start();

  coolingSamples = () => ai.samples;
  const ai: AiManager = new AiManager({
    store: new JsonStore<AiData>(join(config.dataDir, "ai.json"), DEFAULT_AI),
    history: new History(new JsonStore<HistoryData>(join(config.dataDir, "history.json"), { samples: [] })),
    scheduler,
    getState: () => (hcu.isReady ? hcu.state : null),
    getApiKey: () => settings.get().anthropicApiKey,
    setRoomTarget: async (room, t) => {
      const r = await heatingService.setTemperature(room, t);
      await scheduler.tick();
      return `${r.room.name.trim()} steht jetzt vorübergehend auf ${r.temperature} °C.`;
    },
    resumeRoom: async (room) => {
      const r = findRoomName(room);
      scheduler.resume(r.id);
      await scheduler.tick();
      return `${r.name.trim()} folgt wieder dem Heizplan.`;
    },
    timeZone: process.env.HCU_TIMEZONE ?? "Europe/Berlin",
  });
  ai.start();

  const displays = new DisplayScheduler({
    store: new JsonStore<DisplayData>(join(config.dataDir, "displays.json"), DEFAULT_DISPLAYS),
    hcu,
    timeZone: process.env.HCU_TIMEZONE ?? "Europe/Berlin",
  });
  displays.start();

  const updater: Updater = new Updater({
    dataDir: config.dataDir,
    currentVersion: VERSION,
    imageVersion: IMAGE_VERSION,
    getToken: () => settings.get().githubToken,
    isEnabled: () => settings.get().autoUpdate && config.installedOnHcu,
    canRestart: process.env.HCU_LOADER === "1",
  });
  updater.start();

  const createServer = () => {
    const server = new McpServer({ name: "hcu-mcp-server", version: VERSION });
    registerTools(server, hcu, { allowSecurity: config.allowSecurity, scheduler, ai, updater, presence });
    return server;
  };

  if (config.transport === "stdio") {
    await createServer().connect(new StdioServerTransport());
  } else {
    await startHttpServer({
      port: config.port,
      secret: settings.get().mcpSecret,
      oauth,
      createServer,
      api: createApi({ hcu, scheduler, ai, presence, updater, displays }),
      health: () => ({ ok: true, hcuConnected: hcu.isReady, tunnel: tunnel.status, version: VERSION, image: IMAGE_VERSION, update: updater.status.result, ai: aiHealth(ai) }),
    });
    tunnel.configure(settings.get().tunnelToken);
    if (!config.installedOnHcu) {
      console.error(`[mcp] Anmelde-PIN und Schlüssel stehen in ${join(config.dataDir, "settings.json")}`);
    }
  }

  const shutdown = async () => {
    updater.stop();
    displays.stop();
    ai.stop();
    scheduler.stop();
    tunnel.stop();
    await hcu.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(`Start fehlgeschlagen: ${err?.message ?? err}`);
  process.exit(1);
});
