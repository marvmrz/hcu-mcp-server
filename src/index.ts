#!/usr/bin/env node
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

export const VERSION = "0.3.1";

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
    configTemplate: () => configTemplate(settings, tunnel, config.port, oauth.listDevices()),
    onConfigUpdate: (props) => applyConfigUpdate(props, settings, tunnel, () => oauth.revokeAll()),
  });
  hcu.start();

  const scheduler = new Scheduler({
    store: new JsonStore<ScheduleData>(join(config.dataDir, "schedule.json"), DEFAULT_SCHEDULE),
    getState: () => (hcu.isReady ? hcu.state : null),
    setTemperature: async (groupId, t) => {
      await hcu.systemRequest("/hmip/group/heating/setSetPointTemperature", { groupId, setPointTemperature: t });
    },
    timeZone: process.env.HCU_TIMEZONE ?? "Europe/Berlin",
  });
  scheduler.start();

  const createServer = () => {
    const server = new McpServer({ name: "hcu-mcp-server", version: VERSION });
    registerTools(server, hcu, { allowSecurity: config.allowSecurity, scheduler });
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
      health: () => ({ ok: true, hcuConnected: hcu.isReady, tunnel: tunnel.status, version: VERSION }),
    });
    tunnel.configure(settings.get().tunnelToken);
    if (!config.installedOnHcu) {
      console.error(`[mcp] Anmelde-PIN und Schlüssel stehen in ${join(config.dataDir, "settings.json")}`);
    }
  }

  const shutdown = async () => {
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
