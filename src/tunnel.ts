/**
 * Startet cloudflared mit einem Tunnel-Token (aus dem Cloudflare-Dashboard) und hält es am Laufen.
 * Der öffentliche Hostname und das Ziel (http://localhost:8420) werden im Dashboard eingestellt.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";

export type TunnelStatus = "aus" | "startet" | "verbunden" | "Fehler";

export class TunnelManager {
  private child?: ChildProcess;
  private token: string | null = null;
  private restartTimer?: NodeJS.Timeout;
  private delay = 2000;
  status: TunnelStatus = "aus";
  lastError: string | null = null;

  constructor(
    private readonly binary = process.env.CLOUDFLARED_BIN ?? "/usr/local/bin/cloudflared",
    private readonly log: (m: string) => void = (m) => console.error(`[tunnel] ${m}`),
  ) {}

  get available(): boolean {
    return existsSync(this.binary);
  }

  /** Setzt das Token; leeres Token stoppt den Tunnel. */
  configure(token: string | null | undefined): void {
    const next = token?.trim() || null;
    if (next === this.token && (this.child || !next)) return;
    this.token = next;
    this.stop();
    if (next) this.start();
  }

  stop(): void {
    clearTimeout(this.restartTimer);
    const c = this.child;
    this.child = undefined;
    if (c && c.exitCode === null) c.kill("SIGTERM");
    this.status = "aus";
  }

  private start(): void {
    if (!this.token) return;
    if (!this.available) {
      this.status = "Fehler";
      this.lastError = `cloudflared nicht gefunden (${this.binary})`;
      this.log(this.lastError);
      return;
    }
    this.status = "startet";
    // Token per Umgebungsvariable, damit es nicht in der Prozessliste steht.
    const child = spawn(this.binary, ["tunnel", "--no-autoupdate", "run"], {
      env: { ...process.env, TUNNEL_TOKEN: this.token },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;
    const onOutput = (buf: Buffer) => {
      const line = buf.toString();
      if (/Registered tunnel connection/i.test(line)) {
        this.status = "verbunden";
        this.lastError = null;
        this.delay = 2000;
      }
      if (/ERR/.test(line)) this.lastError = line.trim().slice(0, 300);
    };
    child.stdout?.on("data", onOutput);
    child.stderr?.on("data", onOutput);
    child.on("exit", (code) => {
      if (this.child !== child) return;
      this.child = undefined;
      this.status = "Fehler";
      this.log(`cloudflared beendet (Code ${code}), Neustart in ${this.delay / 1000} s`);
      this.restartTimer = setTimeout(() => this.start(), this.delay);
      this.delay = Math.min(this.delay * 2, 300000);
    });
  }
}
