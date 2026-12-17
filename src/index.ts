#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { HcuClient } from "./hcu/client.js";
import { registerTools } from "./mcp/tools.js";
import { startHttpServer } from "./mcp/http.js";

const VERSION = "0.1.0";

async function main(): Promise<void> {
  const config = loadConfig();

  const hcu = new HcuClient({
    url: config.hcuUrl,
    authToken: config.authToken,
    pluginId: config.pluginId,
    friendlyName: { de: "Claude MCP (Heizung)", en: "Claude MCP (heating)" },
    // In HCUweb zeigt die Plugin-Konfiguration das MCP-Zugangsgeheimnis an.
    configTemplate: () => ({
      groups: { access: { friendlyName: "MCP-Zugang", description: "Zugangsdaten für Claude", order: 1 } },
      properties: config.mcpSecret
        ? {
            mcpSecret: {
              dataType: "READONLY",
              friendlyName: "MCP-Zugangsschlüssel",
              description: `Als Bearer-Token oder im Pfad /mcp/<Schlüssel> verwenden. Port ${config.port}.`,
              currentValue: config.mcpSecret,
              groupId: "access",
              order: 1,
            },
          }
        : {},
    }),
  });
  hcu.start();

  const createServer = () => {
    const server = new McpServer({ name: "hcu-mcp-server", version: VERSION });
    registerTools(server, hcu, { allowSecurity: config.allowSecurity });
    return server;
  };

  if (config.transport === "stdio") {
    await createServer().connect(new StdioServerTransport());
  } else {
    await startHttpServer({
      port: config.port,
      secret: config.mcpSecret!,
      createServer,
      health: () => ({ ok: true, hcuConnected: hcu.isReady, version: VERSION }),
    });
    if (config.secretFile) console.error(`[mcp] Zugangsschlüssel liegt in ${config.secretFile}`);
  }

  const shutdown = async () => {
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
