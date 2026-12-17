import { existsSync, readFileSync } from "node:fs";
import { randomBytes, randomInt } from "node:crypto";
import { join } from "node:path";
import { JsonStore, defaultDataDir } from "./store.js";

export interface Config {
  hcuUrl: string;
  authToken: string;
  pluginId: string;
  transport: "stdio" | "http";
  port: number;
  allowSecurity: boolean;
  installedOnHcu: boolean;
  dataDir: string;
}

/** Einstellungen, die über HCUweb geändert werden und in /data/settings.json liegen. */
export interface Settings {
  /** Fester Schlüssel für den Zugang im Heimnetz */
  mcpSecret: string;
  /** PIN für die OAuth-Anmeldung (Claude-Connector, App) */
  pin: string;
  /** Token eines Cloudflare-Tunnels (Dashboard: Zero Trust > Networks > Tunnels) */
  tunnelToken: string;
  /** Öffentliche Adresse, z. B. https://hcu.example.de */
  publicUrl: string;
  /** Claude-API-Schlüssel für den KI-Manager */
  anthropicApiKey: string;
  /** GitHub-Lese-Token für Updates aus dem privaten Repo */
  githubToken: string;
  /** Updates automatisch installieren */
  autoUpdate: boolean;
}

export const DEFAULT_PLUGIN_ID = "io.github.marvmrz.hcu-mcp";
const CONTAINER_TOKEN_FILE = "/TOKEN";

export const newSecret = () => randomBytes(24).toString("base64url");
export const newPin = () => String(randomInt(0, 100_000_000)).padStart(8, "0");

export function loadSettings(dataDir: string, env: NodeJS.ProcessEnv = process.env): JsonStore<Settings> {
  const store = new JsonStore<Settings>(join(dataDir, "settings.json"), { mcpSecret: "", pin: "", tunnelToken: "", publicUrl: "", anthropicApiKey: "", githubToken: "", autoUpdate: true });
  const s = store.get();
  const patch: Partial<Settings> = {};
  if (env.MCP_SECRET) patch.mcpSecret = env.MCP_SECRET.trim();
  else if (!s.mcpSecret) patch.mcpSecret = newSecret();
  if (env.MCP_PIN) patch.pin = env.MCP_PIN.trim();
  else if (!s.pin) patch.pin = newPin();
  if (env.CLOUDFLARE_TUNNEL_TOKEN) patch.tunnelToken = env.CLOUDFLARE_TUNNEL_TOKEN.trim();
  if (env.PUBLIC_URL) patch.publicUrl = env.PUBLIC_URL.trim();
  if (env.ANTHROPIC_API_KEY) patch.anthropicApiKey = env.ANTHROPIC_API_KEY.trim();
  if (Object.keys(patch).length) store.update(patch);
  return store;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const installedOnHcu = existsSync(CONTAINER_TOKEN_FILE);

  let authToken = env.HCU_TOKEN?.trim() ?? "";
  const tokenFile = env.HCU_TOKEN_FILE ?? (installedOnHcu ? CONTAINER_TOKEN_FILE : undefined);
  if (!authToken && tokenFile) authToken = readFileSync(tokenFile, "utf8").trim();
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

  return {
    hcuUrl,
    authToken,
    pluginId: env.HCU_PLUGIN_ID ?? DEFAULT_PLUGIN_ID,
    transport,
    port: Number(env.MCP_PORT ?? 8420),
    allowSecurity: env.HCU_ALLOW_SECURITY === "true",
    installedOnHcu,
    dataDir: defaultDataDir(installedOnHcu),
  };
}
