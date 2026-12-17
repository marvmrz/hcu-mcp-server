/**
 * Kleiner JSON-Speicher für Einstellungen und Anmeldedaten.
 * Auf der HCU liegt er in /data (bleibt bei Updates erhalten), sonst im Ordner ./data.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export class JsonStore<T extends object> {
  private data: T;
  constructor(private readonly file: string, defaults: T) {
    this.data = { ...defaults };
    if (existsSync(file)) {
      try {
        this.data = { ...defaults, ...JSON.parse(readFileSync(file, "utf8")) };
      } catch {
        // kaputte Datei: mit Standardwerten weiter, wird beim nächsten Speichern ersetzt
      }
    }
  }

  get(): T {
    return this.data;
  }

  update(patch: Partial<T>): T {
    this.data = { ...this.data, ...patch };
    this.save();
    return this.data;
  }

  save(): void {
    const dir = join(this.file, "..");
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

export function defaultDataDir(installedOnHcu: boolean): string {
  return process.env.DATA_DIR ?? (installedOnHcu ? "/data" : "./data");
}
