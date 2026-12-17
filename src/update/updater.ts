/**
 * Holt neue App-Versionen aus den GitHub-Releases des Repos (Tag app-vX.Y.Z) und legt sie unter /data/app ab.
 * Der Loader startet die App danach neu. Privates Repo: Lese-Token aus den Plugin-Einstellungen.
 */
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  RESTART_CODE,
  appDir,
  appFile,
  compareVersions,
  readBad,
  sha256,
  type AppManifest,
} from "./common.js";

export interface UpdaterDeps {
  dataDir: string;
  currentVersion: string;
  imageVersion: string;
  repo?: string;
  getToken: () => string;
  isEnabled: () => boolean;
  /** true, wenn der Loader läuft und neu starten kann */
  canRestart?: boolean;
  fetchImpl?: typeof fetch;
  exit?: (code: number) => void;
  log?: (msg: string) => void;
}

export interface UpdateStatus {
  lastCheck: string | null;
  result: string;
  latest: string | null;
}

interface Release {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  assets: Array<{ name: string; url: string; size: number }>;
}

export class Updater {
  private timer: NodeJS.Timeout | null = null;
  private busy: Promise<string> | null = null;
  status: UpdateStatus = { lastCheck: null, result: "noch nicht geprüft", latest: null };

  constructor(private readonly deps: UpdaterDeps) {}

  private get repo() {
    return this.deps.repo ?? "marvmrz/hcu-mcp-server";
  }

  /** Erste Prüfung nach 2 Minuten, dann alle 6 Stunden. */
  start(everyMs = 6 * 3_600_000, firstMs = 120_000): void {
    this.stop();
    const run = () => {
      if (this.deps.isEnabled()) void this.check(true).catch(() => {});
    };
    setTimeout(run, firstMs).unref();
    this.timer = setInterval(run, everyMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Prüft auf eine neue Version und installiert sie, wenn install = true. */
  check(install: boolean): Promise<string> {
    if (!this.busy) {
      this.busy = this.doCheck(install)
        .then((r) => {
          this.status = { ...this.status, lastCheck: new Date().toISOString(), result: r };
          return r;
        })
        .catch((e) => {
          const r = `Fehler: ${e instanceof Error ? e.message : String(e)}`;
          this.status = { ...this.status, lastCheck: new Date().toISOString(), result: r };
          this.log(r);
          return r;
        })
        .finally(() => {
          this.busy = null;
        });
    }
    return this.busy;
  }

  private async api(url: string, accept: string): Promise<Response> {
    const token = this.deps.getToken().trim();
    const headers: Record<string, string> = {
      Accept: accept,
      "User-Agent": "hcu-mcp-server",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await (this.deps.fetchImpl ?? fetch)(url, { headers, redirect: "follow" });
    if (res.status === 404 || res.status === 401) {
      throw new Error(token ? "GitHub verweigert den Zugriff, Lese-Token prüfen." : "Kein GitHub-Lese-Token hinterlegt (HCUweb > Plugin-Einstellungen).");
    }
    if (!res.ok) throw new Error(`GitHub antwortet mit ${res.status}.`);
    return res;
  }

  private async doCheck(install: boolean): Promise<string> {
    const res = await this.api(`https://api.github.com/repos/${this.repo}/releases?per_page=30`, "application/vnd.github+json");
    const releases = (await res.json()) as Release[];
    const bad = readBad(this.deps.dataDir);
    const candidates = releases
      .filter((r) => !r.draft && !r.prerelease && r.tag_name.startsWith("app-v"))
      .map((r) => ({ r, version: r.tag_name.slice(5) }))
      .filter((c) => !bad.includes(c.version))
      .sort((a, b) => compareVersions(b.version, a.version));
    const best = candidates[0];
    this.status.latest = best?.version ?? null;
    if (!best || compareVersions(best.version, this.deps.currentVersion) <= 0) {
      return `Aktuell (${this.deps.currentVersion}).`;
    }
    if (!install) return `Neue Version ${best.version} verfügbar (läuft: ${this.deps.currentVersion}).`;

    const asset = (name: string) => {
      const a = best.r.assets.find((x) => x.name === name);
      if (!a) throw new Error(`Release ${best.r.tag_name} ist unvollständig (${name} fehlt).`);
      return a;
    };
    const manifest = (await (await this.api(asset("manifest.json").url, "application/octet-stream")).json()) as AppManifest;
    if (manifest.version !== best.version) throw new Error(`Manifest passt nicht zum Release (${manifest.version}).`);
    if (compareVersions(this.deps.imageVersion, manifest.minImage) < 0) {
      return `Version ${manifest.version} braucht ein neueres Plugin (mindestens ${manifest.minImage}, installiert ${this.deps.imageVersion}). Bitte einmal hochladen.`;
    }
    const app = Buffer.from(await (await this.api(asset("app.mjs").url, "application/octet-stream")).arrayBuffer());
    if (sha256(app) !== manifest.sha256) throw new Error("Prüfsumme stimmt nicht, Update verworfen.");

    const file = appFile(this.deps.dataDir, manifest.version);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, app);
    renameSync(`${file}.tmp`, file);
    const cur = join(appDir(this.deps.dataDir), "current.json");
    writeFileSync(`${cur}.tmp`, JSON.stringify({ version: manifest.version, sha256: manifest.sha256 }));
    renameSync(`${cur}.tmp`, cur);
    this.log(`Version ${manifest.version} installiert.`);

    if (this.deps.canRestart) {
      setTimeout(() => (this.deps.exit ?? process.exit)(RESTART_CODE), 1500).unref();
      return `Version ${manifest.version} installiert, Neustart läuft (dauert ein paar Sekunden).`;
    }
    return `Version ${manifest.version} abgelegt, wird beim nächsten Start aktiv.`;
  }

  private log(msg: string): void {
    (this.deps.log ?? ((s: string) => console.error(`[update] ${s}`)))(msg);
  }
}
