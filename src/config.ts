import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";

export interface Config {
  hcuUrl: string;
  authToken: string;
  pluginId: string;
  transport: "stdio" | "http";
  port: number;
  /** Geheimnis für den MCP-Zugang über HTTP (Bearer-Token oder Pfad /mcp/<secret>). */
  mcpSecret: string | null;
  secretFile: string | null;
  allowSecurity: boolean;
  installedOnHcu: boolean;
}

export const DEFAULT_PLUGIN_ID = "io.github.marvmrz.hcu-mcp";
const CONTAINER_TOKEN_FILE = "/TOKEN";
const CONTAINER_DATA_DIR = "/data";

function readTrimmed(path: string): string {
  return readFileSync(path, "utf8").trim();
}

/** Liest oder erzeugt das MCP-Zugangsgeheimnis (wird in /data gespeichert und in HCUweb angezeigt). */
export function loadOrCreateSecret(file: string): string {
  if (existsSync(file)) {
    const s = readTrimmed(file);
    if (s.length >= 24) return s;
  }
  const secret = randomBytes(24).toString("base64url");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, secret + "\n", { mode: 0o600 });
  return secret;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const installedOnHcu = existsSync(CONTAINER_TOKEN_FILE);

  let authToken = env.HCU_TOKEN?.trim() ?? "";
  const tokenFile = env.HCU_TOKEN_FILE ?? (installedOnHcu ? CONTAINER_TOKEN_FILE : undefined);
  if (!authToken && tokenFile) authToken = readTrimmed(tokenFile);
  if (!authToken) {
    throw new Error("Kein HCU-Token: HCU_TOKEN oder HCU_TOKEN_FILE setzen (Token holen mit `npm run token`).");
  }

  let hcuUrl = env.HCU_URL?.trim();
  if (!hcuUrl) {
    if (env.HCU_HOST) hcuUrl = `wss://${env.HCU_HOST.trim()}:9001`;
    else if (installedOnHcu) hcuUrl = "wss://host.containers.internal:9001";
    else throw new Error("HCU_HOST fehlt, z. B. HCU_HOST=hcu1-ABCD.local");
  }

  const transport = (env.MCP_TRANSPORT ?? (installedOnHcu ? "http" : "stdio")) as Config["transport"];
  if (transport !== "stdio" && transport !== "http") throw new Error("MCP_TRANSPORT muss stdio oder http sein.");

  let mcpSecret: string | null = env.MCP_SECRET?.trim() || null;
  let secretFile: string | null = null;
  if (transport === "http" && !mcpSecret) {
    secretFile = env.MCP_SECRET_FILE ?? (installedOnHcu ? `${CONTAINER_DATA_DIR}/mcp-secret` : "./.mcp-secret");
    mcpSecret = loadOrCreateSecret(secretFile);
  }

  return {
    hcuUrl,
    authToken,
    pluginId: env.HCU_PLUGIN_ID ?? DEFAULT_PLUGIN_ID,
    transport,
    port: Number(env.MCP_PORT ?? 8420),
    mcpSecret,
    secretFile,
    allowSecurity: env.HCU_ALLOW_SECURITY === "true",
    installedOnHcu,
  };
}
