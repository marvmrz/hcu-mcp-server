/**
 * Gemeinsames für Loader und Updater: Ablage der nachgeladenen App-Versionen unter /data/app.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Exit-Code, mit dem die App dem Loader sagt: neue Version liegt bereit, bitte neu starten. */
export const RESTART_CODE = 75;

export interface AppManifest {
  version: string;
  sha256: string;
  /** Mindestversion des Plugin-Images (Node, cloudflared, Loader) */
  minImage: string;
  builtAt?: string;
  commit?: string;
}

export interface CurrentApp {
  version: string;
  sha256: string;
}

export const appDir = (dataDir: string) => join(dataDir, "app");
export const appFile = (dataDir: string, version: string) => join(appDir(dataDir), version, "app.mjs");

/** -1, 0, 1 für Versionen wie 0.4.12 */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(".").map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

export const sha256 = (buf: Buffer | string) => createHash("sha256").update(buf).digest("hex");

function readJson<T>(file: string, fallback: T): T {
  try {
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : fallback;
  } catch {
    return fallback;
  }
}

export const readCurrent = (dataDir: string) => readJson<CurrentApp | null>(join(appDir(dataDir), "current.json"), null);
export const readBad = (dataDir: string) => readJson<string[]>(join(appDir(dataDir), "bad.json"), []);

/**
 * Welche App soll laufen? Die nachgeladene, wenn sie neuer als das Image ist,
 * nicht als kaputt markiert und die Prüfsumme stimmt. Sonst null (= eingebaute).
 */
export function pickApp(dataDir: string, imageVersion: string): { version: string; file: string } | null {
  const cur = readCurrent(dataDir);
  if (!cur || compareVersions(cur.version, imageVersion) <= 0) return null;
  if (readBad(dataDir).includes(cur.version)) return null;
  const file = appFile(dataDir, cur.version);
  if (!existsSync(file)) return null;
  if (sha256(readFileSync(file)) !== cur.sha256) return null;
  return { version: cur.version, file };
}
