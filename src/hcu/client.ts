/**
 * Client für die Homematic IP Connect API (WebSocket, Port 9001).
 *
 * Aufgaben:
 * - Verbindung mit authtoken / plugin-id aufbauen und bei Abbruch neu verbinden
 * - Plugin-Status (PLUGIN_STATE_RESPONSE) melden
 * - Systemzustand laden und über Events aktuell halten
 * - HMIP_SYSTEM_REQUESTs senden und die passende Antwort zuordnen
 */
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { applyEventTransaction, emptyState, stateFromResponse, type Json, type SystemState } from "./state.js";

export interface HcuClientOptions {
  /** z. B. wss://hcu1-ABCD.local:9001 oder wss://host.containers.internal:9001 */
  url: string;
  authToken: string;
  pluginId: string;
  friendlyName?: Record<string, string>;
  /** Die HCU nutzt ein selbstsigniertes Zertifikat. Standard: false (nicht prüfen). */
  rejectUnauthorized?: boolean;
  requestTimeoutMs?: number;
  /** Liefert die Konfigurationsseite, die HCUweb für das Plugin anzeigt. */
  configTemplate?: () => Json;
  /** Wird aufgerufen, wenn in HCUweb Einstellungen gespeichert werden. */
  onConfigUpdate?: (properties: Json) => Promise<string | void> | string | void;
  log?: (msg: string) => void;
}

export class HcuError extends Error {
  constructor(message: string, readonly code?: number, readonly errorCode?: string, readonly path?: string) {
    super(message);
    this.name = "HcuError";
  }
}

interface Pending {
  resolve: (msg: Json) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class HcuClient extends EventEmitter {
  state: SystemState = emptyState();
  private ws?: WebSocket;
  private pending = new Map<string, Pending>();
  private stopped = false;
  private reconnectDelay = 1000;
  private reconnectTimer?: NodeJS.Timeout;
  private ready = false;
  private readyWaiters: Array<() => void> = [];
  private readonly log: (msg: string) => void;

  constructor(private readonly opts: HcuClientOptions) {
    super();
    this.log = opts.log ?? ((m) => console.error(`[hcu] ${m}`));
  }

  get isReady(): boolean {
    return this.ready;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.failAllPending(new HcuError("Client wurde beendet"));
    const ws = this.ws;
    this.ws = undefined;
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((resolve) => {
        ws.once("close", () => resolve());
        ws.close();
        setTimeout(resolve, 1000).unref();
      });
    }
  }

  /** Wartet, bis die Verbindung steht und der Systemzustand geladen ist. */
  waitUntilReady(timeoutMs = 15000): Promise<void> {
    if (this.ready) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.readyWaiters = this.readyWaiters.filter((w) => w !== done);
        reject(new HcuError("Keine Verbindung zur HCU (Zeitüberschreitung). Ist die HCU erreichbar und das Token gültig?"));
      }, timeoutMs);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      this.readyWaiters.push(done);
    });
  }

  /** Sendet einen HMIP_SYSTEM_REQUEST und liefert den Body der Antwort (bei Code 200). */
  async systemRequest(path: string, body: Json = {}): Promise<Json | undefined> {
    const reply = await this.send("HMIP_SYSTEM_REQUEST", { path, body });
    if (reply.type === "ERROR_RESPONSE") {
      const e = reply.body?.error ?? {};
      throw new HcuError(`HCU meldet Fehler: ${e.code ?? "ERROR"} ${e.message ?? ""}`.trim(), undefined, e.code, path);
    }
    const code: number = reply.body?.code;
    if (code !== 200) {
      const errorCode: string | undefined = reply.body?.body?.errorCode;
      throw new HcuError(`HCU lehnt ${path} ab: ${errorCode ?? "Code " + code}`, code, errorCode, path);
    }
    return reply.body?.body;
  }

  /** Lädt den kompletten Systemzustand neu. */
  async refreshState(): Promise<SystemState> {
    const body = await this.systemRequest("/hmip/home/getSystemState", {});
    this.state = stateFromResponse(body);
    this.emit("state", this.state);
    return this.state;
  }

  // ---------------------------------------------------------------------------

  private connect(): void {
    if (this.stopped) return;
    const ws = new WebSocket(this.opts.url, {
      rejectUnauthorized: this.opts.rejectUnauthorized ?? false,
      headers: {
        authtoken: this.opts.authToken.trim(),
        "plugin-id": this.opts.pluginId,
        "hmip-system-events": "true",
      },
    });
    this.ws = ws;

    ws.on("open", () => {
      this.log(`verbunden mit ${this.opts.url}`);
      this.reconnectDelay = 1000;
      this.sendPluginState();
      this.refreshState()
        .then(() => this.markReady())
        .catch((err) => this.log(`Systemzustand konnte nicht geladen werden: ${err.message}`));
    });

    ws.on("message", (data) => this.handleMessage(data.toString()));

    ws.on("unexpected-response", (_req, res) => {
      this.log(`Verbindung abgelehnt: HTTP ${res.statusCode} (Token oder Plugin-ID falsch?)`);
    });

    ws.on("error", (err) => this.log(`WebSocket-Fehler: ${err.message}`));

    ws.on("close", () => {
      if (this.ws === ws) this.ws = undefined;
      this.ready = false;
      this.failAllPending(new HcuError("Verbindung zur HCU unterbrochen"));
      this.emit("disconnected");
      if (!this.stopped) {
        const delay = this.reconnectDelay;
        this.reconnectDelay = Math.min(this.reconnectDelay * 2, 60000);
        this.log(`Verbindung getrennt, neuer Versuch in ${Math.round(delay / 1000)} s`);
        this.reconnectTimer = setTimeout(() => this.connect(), delay);
      }
    });
  }

  private markReady(): void {
    this.ready = true;
    const waiters = this.readyWaiters;
    this.readyWaiters = [];
    waiters.forEach((w) => w());
    this.emit("ready");
  }

  private send(type: string, body: Json, id: string = randomUUID()): Promise<Json> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new HcuError("Keine Verbindung zur HCU"));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HcuError(`Keine Antwort der HCU auf ${type} (Zeitüberschreitung)`));
      }, this.opts.requestTimeoutMs ?? 15000);
      this.pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, pluginId: this.opts.pluginId, type, body }));
    });
  }

  private reply(id: string, type: string, body: Json): void {
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ id, pluginId: this.opts.pluginId, type, body }));
    }
  }

  private sendPluginState(id: string = randomUUID()): void {
    const body: Json = { pluginReadinessStatus: "READY" };
    if (this.opts.friendlyName) body.friendlyName = this.opts.friendlyName;
    this.reply(id, "PLUGIN_STATE_RESPONSE", body);
  }

  private failAllPending(err: Error): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }

  private handleMessage(raw: string): void {
    let msg: Json;
    try {
      msg = JSON.parse(raw);
    } catch {
      this.log(`Unlesbare Nachricht ignoriert: ${raw.slice(0, 200)}`);
      return;
    }

    switch (msg.type) {
      case "PLUGIN_STATE_REQUEST":
        this.sendPluginState(msg.id);
        return;
      case "HMIP_SYSTEM_EVENT":
        applyEventTransaction(this.state, msg.body?.eventTransaction);
        this.emit("event", msg.body?.eventTransaction);
        return;
      case "CONFIG_TEMPLATE_REQUEST":
        this.reply(msg.id, "CONFIG_TEMPLATE_RESPONSE", this.opts.configTemplate?.() ?? { properties: {} });
        return;
      case "CONFIG_UPDATE_REQUEST":
        void this.handleConfigUpdate(msg);
        return;
      case "DISCOVER_REQUEST":
        // Dieses Plugin bindet keine eigenen Geräte ein: laut Doku einfach ignorieren.
        return;
    }

    const pending = msg.id ? this.pending.get(msg.id) : undefined;
    if (pending) {
      clearTimeout(pending.timer);
      this.pending.delete(msg.id);
      pending.resolve(msg);
      return;
    }
    if (msg.type === "ERROR_RESPONSE") {
      this.log(`Fehler von der HCU: ${JSON.stringify(msg.body?.error)}`);
    }
  }

  private async handleConfigUpdate(msg: Json): Promise<void> {
    try {
      const message = await this.opts.onConfigUpdate?.(msg.body?.properties ?? {});
      this.reply(msg.id, "CONFIG_UPDATE_RESPONSE", { status: "APPLIED", ...(message ? { message } : {}) });
    } catch (err: any) {
      this.reply(msg.id, "CONFIG_UPDATE_RESPONSE", { status: "FAILED", message: String(err?.message ?? err) });
    }
  }
}
