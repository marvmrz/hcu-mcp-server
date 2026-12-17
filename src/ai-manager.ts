/**
 * KI-Manager: Claude schaut regelmäßig auf Temperaturen, Ventile und Heizplan und
 * passt den Plan selbst an (z. B. Vorlauf pro Raum, Grundtemperaturen).
 *
 * Grenzen: Er ändert nur den Heizplan dieses Servers, nie Modi, Urlaub oder Geräte.
 * Temperaturen bleiben in einem festen Bereich, jede Änderung wird mit Begründung protokolliert.
 * Die Regelung selbst bleibt lokal: Fällt die KI aus, läuft der Plan unverändert weiter.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { BetaMessageParam, BetaTool, BetaToolResultBlockParam } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import { JsonStore } from "./store.js";
import { heatingRooms, homeClimate } from "./heating.js";
import type { SystemState } from "./hcu/state.js";
import {
  DAY_KEYS,
  describeSchedule,
  roomKey,
  validateRoomSchedule,
  type RoomSchedule,
  type SchedulePeriod,
  type Scheduler,
} from "./schedule.js";

export const AI_MODEL = "claude-opus-5-5";
const MAX_STEPS = 8;
const HISTORY_DAYS = 7;
const SAMPLE_MINUTES = 15;

export interface AiChange {
  room: string;
  what: string;
  reason: string;
}

export interface AiLogEntry {
  at: string;
  trigger: string;
  summary: string;
  changes: AiChange[];
  error?: string;
}

export interface AiData {
  enabled: boolean;
  /** Abstand der Durchläufe in Minuten */
  intervalMinutes: number;
  minTemperature: number;
  maxTemperature: number;
  /** Wünsche des Haushalts in eigenen Worten */
  wishes: string;
  log: AiLogEntry[];
  lastRunAt: number;
}

export const DEFAULT_AI: AiData = {
  enabled: false,
  intervalMinutes: 180,
  minTemperature: 16,
  maxTemperature: 23,
  wishes:
    "Fußbodenheizung, sehr träge. Schlafzimmer so kalt wie möglich (dort ist es immer zu warm). " +
    "Wohnräume tagsüber an Werktagen nicht warm, weil wir im Büro (Homeoffice) oder auf der Arbeit sind. " +
    "Bad morgens warm.",
  log: [],
  lastRunAt: 0,
};

/** Ein Messpunkt pro Raum */
export interface Sample {
  t: number;
  room: string;
  actual: number | null;
  setPoint: number | null;
  valve: number | null;
}

export interface HistoryData {
  samples: Sample[];
}

export class History {
  constructor(private readonly store: JsonStore<HistoryData>) {}

  record(state: SystemState, now = Date.now()): void {
    const last = this.store.get().samples.at(-1);
    if (last && now - last.t < SAMPLE_MINUTES * 60_000 - 30_000) return;
    const fresh = heatingRooms(state)
      .filter((r) => !r.standalone)
      .map((r) => ({
        t: now,
        room: roomKey(r.name),
        actual: r.actualTemperature,
        setPoint: r.setPointTemperature,
        valve: r.valvePosition ?? (r.heatingOn === null ? null : r.heatingOn ? 100 : 0),
      }));
    if (!fresh.length) return;
    const cutoff = now - HISTORY_DAYS * 86_400_000;
    const samples = [...this.store.get().samples.filter((s) => s.t >= cutoff), ...fresh];
    this.store.update({ samples });
  }

  /** Stündliche Zusammenfassung eines Raums: Zeit, ist, soll, Ventil-Mittel. */
  hourly(room: string, hours: number, timeZone: string, now = Date.now()): string {
    const from = now - hours * 3_600_000;
    const key = roomKey(room).toLowerCase();
    const buckets = new Map<number, Sample[]>();
    for (const s of this.store.get().samples) {
      if (s.t < from || s.room.toLowerCase() !== key) continue;
      const h = Math.floor(s.t / 3_600_000);
      buckets.set(h, [...(buckets.get(h) ?? []), s]);
    }
    if (!buckets.size) return `Keine Messwerte für ${room} in den letzten ${hours} Stunden.`;
    const fmt = new Intl.DateTimeFormat("de-DE", { timeZone, weekday: "short", day: "2-digit", hour: "2-digit", minute: "2-digit" });
    const avg = (xs: Array<number | null>) => {
      const v = xs.filter((x): x is number => x !== null);
      return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10 : null;
    };
    const lines = ["Zeit | ist °C | soll °C | Ventil % (Mittel der Stunde)"];
    for (const [h, ss] of [...buckets.entries()].sort((a, b) => a[0] - b[0])) {
      lines.push(`${fmt.format(new Date(h * 3_600_000))} | ${avg(ss.map((s) => s.actual)) ?? "–"} | ${avg(ss.map((s) => s.setPoint)) ?? "–"} | ${avg(ss.map((s) => s.valve)) ?? "–"}`);
    }
    return lines.join("\n");
  }
}

const SYSTEM_PROMPT = `Du managst die Heizung einer Wohnung mit Homematic IP (Fußbodenheizung, Wärmepumpe, Wandthermostate schalten die Stellantriebe).
Die Regelung läuft lokal. Du stellst nur den Heizplan des Servers ein: pro Raum eine Grundtemperatur, Zeiträume mit anderen Temperaturen und einen Vorlauf (so viele Minuten vorher beginnt das Aufheizen).

So arbeitest du:
- Lies den Zustand und bei Bedarf den Verlauf einzelner Räume. Ändere nur, wenn der Verlauf es klar begründet oder der Plan den Wünschen widerspricht. Nichts ändern ist oft richtig.
- Fußbodenheizung ist träge (Stunden). Reagiere nicht auf kurze Schwankungen, kleine Schritte (höchstens 1 °C oder 30 Minuten Vorlauf pro Durchlauf und Raum).
- Typische Anpassungen: Vorlauf verlängern, wenn ein Raum zum Beginn eines Zeitraums deutlich zu kalt ist; verkürzen, wenn er schon lange vorher zu warm ist. Grundtemperatur senken, wenn ein Raum dauerhaft über dem Soll liegt und das unerwünscht ist.
- Halte dich an die Wünsche des Haushalts. Wenn Wünsche und Messwerte sich widersprechen, schreib das in die Zusammenfassung statt hart einzugreifen.
- Jede Änderung braucht eine kurze, konkrete Begründung mit Messwerten.
- Schließe mit einer Zusammenfassung in 1 bis 3 Sätzen auf Deutsch, für den Haushalt verständlich.`;

const CHAT_PROMPT = `Du bist die Heizungs-Assistenz in der App eines Haushalts (Fußbodenheizung, träge).
Antworte kurz, freundlich und auf Deutsch, in ganzen Sätzen ohne Fachjargon.
Du kannst den Zustand lesen, den Verlauf ansehen, einen Raum vorübergehend wärmer oder kälter stellen und den Heizplan ändern.
Ändere nur, worum gebeten wird. Bei dauerhaften Planänderungen sag kurz, was du geändert hast. Weise darauf hin, dass Fußbodenheizung Stunden braucht, wenn das für die Erwartung wichtig ist.`;

export interface AiManagerDeps {
  store: JsonStore<AiData>;
  history: History;
  scheduler: Scheduler;
  getState: () => SystemState | null;
  getApiKey: () => string;
  timeZone?: string;
  now?: () => number;
  /** Für den Chat: Temperatur eines Raums vorübergehend setzen bzw. zurück auf den Plan */
  setRoomTarget?: (room: string, temperature: number) => Promise<string>;
  resumeRoom?: (room: string) => Promise<string>;
  /** Für Tests: eigener Client */
  client?: Pick<Anthropic, "beta">;
  log?: (msg: string) => void;
}

export class AiManager {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<AiLogEntry> | null = null;
  private readonly timeZone: string;

  constructor(private readonly deps: AiManagerDeps) {
    this.timeZone = deps.timeZone ?? "Europe/Berlin";
  }

  get data(): AiData {
    return this.deps.store.get();
  }

  get hasKey(): boolean {
    return this.deps.getApiKey().trim().length > 0;
  }

  /** Läuft jede Minute: Messwerte sammeln, bei Fälligkeit einen Durchlauf starten. */
  start(intervalMs = 60_000): void {
    this.stop();
    this.timer = setInterval(() => void this.tick().catch((e) => this.log(`Fehler: ${e?.message ?? e}`)), intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    const state = this.deps.getState();
    if (!state) return;
    this.deps.history.record(state, this.now());
    const d = this.data;
    if (!d.enabled || !this.hasKey || this.running) return;
    if (this.now() - d.lastRunAt < d.intervalMinutes * 60_000) return;
    await this.run("Zeitplan");
  }

  update(patch: Partial<Pick<AiData, "enabled" | "intervalMinutes" | "wishes" | "minTemperature" | "maxTemperature">>): AiData {
    if (patch.intervalMinutes !== undefined && (patch.intervalMinutes < 30 || patch.intervalMinutes > 1440)) {
      throw new Error("Abstand muss zwischen 30 und 1440 Minuten liegen.");
    }
    const min = patch.minTemperature ?? this.data.minTemperature;
    const max = patch.maxTemperature ?? this.data.maxTemperature;
    if (min < 5 || max > 30 || min >= max) throw new Error("Temperaturbereich ungültig (5 bis 30 °C, min < max).");
    return this.deps.store.update(patch);
  }

  /** Ein Durchlauf; parallele Aufrufe warten auf denselben Lauf. */
  run(trigger: string): Promise<AiLogEntry> {
    if (!this.running) {
      this.running = this.runOnce(trigger).finally(() => {
        this.running = null;
      });
    }
    return this.running;
  }

  private async runOnce(trigger: string): Promise<AiLogEntry> {
    const entry: AiLogEntry = { at: new Date(this.now()).toISOString(), trigger, summary: "", changes: [] };
    this.deps.store.update({ lastRunAt: this.now() });
    try {
      const state = this.deps.getState();
      if (!state) throw new Error("Keine Verbindung zur HCU.");
      if (!this.hasKey) throw new Error("Kein Claude-API-Schlüssel hinterlegt (HCUweb > Plugin-Einstellungen).");

      entry.summary = await this.loop(SYSTEM_PROMPT, [{ role: "user", content: this.briefing(state) }], this.tools(), entry);
      if (!entry.summary) entry.summary = entry.changes.length ? "Plan angepasst." : "Keine Änderung.";
    } catch (e) {
      entry.error = e instanceof Error ? e.message : String(e);
      entry.summary = entry.summary || "Durchlauf fehlgeschlagen.";
      this.log(entry.error);
    }
    const log = [...this.data.log, entry].slice(-200);
    this.deps.store.update({ log });
    return entry;
  }

  /** Werkzeug-Schleife mit Claude; gibt den Schlusstext zurück. */
  private async loop(system: string, messages: BetaMessageParam[], tools: BetaTool[], entry: AiLogEntry): Promise<string> {
    const client = this.deps.client ?? new Anthropic({ apiKey: this.deps.getApiKey().trim() });
    for (let step = 0; step < MAX_STEPS; step++) {
      const res = await client.beta.messages.create({
        model: AI_MODEL,
        max_tokens: 8000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        output_config: { effort: "medium" },
        system,
        tools,
        messages,
      });
      if (res.stop_reason === "refusal") throw new Error("Claude hat die Anfrage abgelehnt.");
      messages.push({ role: "assistant", content: res.content });
      const toolUses = res.content.filter((b) => b.type === "tool_use");
      if (res.stop_reason !== "tool_use" || toolUses.length === 0) {
        return res.content
          .filter((b) => b.type === "text")
          .map((b) => (b as { text: string }).text)
          .join("\n")
          .trim();
      }
      const results: BetaToolResultBlockParam[] = [];
      for (const tu of toolUses) {
        const { id, name, input } = tu as { id: string; name: string; input: unknown };
        let content: string;
        let isError = false;
        try {
          content = await this.execute(name, input, entry);
        } catch (e) {
          content = `Fehler: ${e instanceof Error ? e.message : String(e)}`;
          isError = true;
        }
        results.push({ type: "tool_result", tool_use_id: id, content, is_error: isError });
      }
      messages.push({ role: "user", content: results });
    }
    return "";
  }

  /**
   * Chat aus der App: Claude beantwortet Fragen und darf mit denselben Grenzen
   * den Plan ändern oder einen Raum vorübergehend wärmer/kälter stellen.
   */
  async chat(history: Array<{ role: "user" | "assistant"; text: string }>, device: string): Promise<{ reply: string; actions: Array<{ summary: string }> }> {
    const state = this.deps.getState();
    if (!state) throw new Error("Keine Verbindung zur HCU.");
    if (!this.hasKey) throw new Error("Kein Claude-API-Schlüssel hinterlegt (HCUweb > Plugin-Einstellungen).");
    const turns = history.filter((m) => m.text?.trim()).slice(-20);
    if (!turns.length || turns.at(-1)!.role !== "user") throw new Error("Die letzte Nachricht muss von dir sein.");
    const entry: AiLogEntry = { at: new Date(this.now()).toISOString(), trigger: `Chat (${device})`, summary: "", changes: [] };
    const messages: BetaMessageParam[] = turns.map((m, i) => ({
      role: m.role,
      content: i === 0 && m.role === "user" ? `${this.briefing(state)}\n\n---\nNachricht von ${device}:\n${m.text}` : m.text,
    }));
    if (messages[0].role !== "user") messages.unshift({ role: "user", content: this.briefing(state) });
    const reply = await this.loop(CHAT_PROMPT, messages, this.chatTools(), entry);
    entry.summary = reply.slice(0, 300) || "Chat";
    if (entry.changes.length) this.deps.store.update({ log: [...this.data.log, entry].slice(-200) });
    return { reply: reply || "Erledigt.", actions: entry.changes.map((c) => ({ summary: `${c.room}: ${c.what}` })) };
  }

  private chatTools(): BetaTool[] {
    return [
      ...this.tools(),
      {
        name: "set_room_target",
        description: "Stellt einen Raum vorübergehend auf eine Temperatur (gilt bis zum nächsten Wechsel im Plan, höchstens 4 Stunden).",
        input_schema: {
          type: "object",
          properties: { room: { type: "string" }, temperature: { type: "number" }, reason: { type: "string" } },
          required: ["room", "temperature", "reason"],
        },
      },
      {
        name: "resume_room",
        description: "Lässt einen Raum wieder dem Heizplan folgen (hebt eine vorübergehende Änderung auf).",
        input_schema: {
          type: "object",
          properties: { room: { type: "string" }, reason: { type: "string" } },
          required: ["room", "reason"],
        },
      },
    ];
  }

  briefing(state: SystemState): string {
    const now = new Date(this.now());
    const time = new Intl.DateTimeFormat("de-DE", { timeZone: this.timeZone, dateStyle: "full", timeStyle: "short" }).format(now);
    const climate = homeClimate(state);
    const rooms = heatingRooms(state)
      .filter((r) => !r.standalone)
      .map(
        (r) =>
          `- ${roomKey(r.name)}: ist ${r.actualTemperature ?? "–"} °C, soll ${r.setPointTemperature ?? "–"} °C, Ventil ${r.valvePosition ?? "–"} %, ` +
          `Luftfeuchte ${r.humidity ?? "–"} %, Modus ${r.controlMode ?? "–"}${r.boost ? ", Boost" : ""}`,
      );
    const recent = this.data.log
      .slice(-5)
      .map((e) => `- ${e.at}: ${e.summary}${e.changes.length ? ` (Änderungen: ${e.changes.map((c) => `${c.room} ${c.what}`).join("; ")})` : ""}`);
    return [
      `Jetzt: ${time} (${this.timeZone}).`,
      `Abwesenheit/Urlaub: ${climate.absenceType ?? "–"}.`,
      "",
      "Wünsche des Haushalts:",
      this.data.wishes || "(keine angegeben)",
      "",
      `Erlaubter Temperaturbereich für den Plan: ${this.data.minTemperature} bis ${this.data.maxTemperature} °C.`,
      "",
      "Räume jetzt:",
      ...rooms,
      "",
      describeSchedule(this.deps.scheduler.data, this.deps.scheduler.status),
      "",
      "Deine letzten Durchläufe:",
      ...(recent.length ? recent : ["- noch keine"]),
    ].join("\n");
  }

  private tools(): BetaTool[] {
    const period = {
      type: "object",
      properties: {
        days: {
          anyOf: [
            { type: "string", enum: ["täglich", "werktags", "wochenende"] },
            { type: "array", items: { type: "string", enum: [...DAY_KEYS] }, minItems: 1 },
          ],
        },
        from: { type: "string", description: "HH:MM" },
        to: { type: "string", description: "HH:MM" },
        temperature: { type: "number" },
      },
      required: ["days", "from", "to", "temperature"],
    };
    return [
      {
        name: "get_history",
        description: "Stündlicher Verlauf eines Raums (ist, soll, Ventil) der letzten Stunden, höchstens 168.",
        input_schema: {
          type: "object",
          properties: { room: { type: "string" }, hours: { type: "integer", minimum: 1, maximum: 168 } },
          required: ["room", "hours"],
        },
      },
      {
        name: "set_room_lead",
        description: "Setzt den Vorlauf (Minuten, 0 bis 240) für einen Raum.",
        input_schema: {
          type: "object",
          properties: {
            room: { type: "string" },
            leadMinutes: { type: "integer", minimum: 0, maximum: 240 },
            reason: { type: "string", description: "Begründung mit Messwerten" },
          },
          required: ["room", "leadMinutes", "reason"],
        },
      },
      {
        name: "set_room_schedule",
        description:
          "Ersetzt den Plan eines Raums (Grundtemperatur und Zeiträume). Nur nutzen, wenn sich Temperaturen oder Zeiten ändern sollen; vorhandene Zeiträume vollständig mitgeben.",
        input_schema: {
          type: "object",
          properties: {
            room: { type: "string" },
            base: { type: "number" },
            periods: { type: "array", items: period },
            reason: { type: "string", description: "Begründung mit Messwerten" },
          },
          required: ["room", "base", "periods", "reason"],
        },
      },
    ];
  }

  private findPlanRoom(room: string): [string, RoomSchedule] {
    const key = Object.keys(this.deps.scheduler.data.rooms).find((k) => k.toLowerCase() === roomKey(room).toLowerCase());
    if (!key) throw new Error(`${room} ist nicht im Heizplan. Räume im Plan: ${Object.keys(this.deps.scheduler.data.rooms).join(", ")}`);
    return [key, this.deps.scheduler.data.rooms[key]];
  }

  private checkRange(t: number, what: string): void {
    const { minTemperature: min, maxTemperature: max } = this.data;
    if (t < min || t > max) throw new Error(`${what}: ${t} °C liegt außerhalb des erlaubten Bereichs ${min} bis ${max} °C.`);
  }

  async execute(name: string, input: unknown, entry: AiLogEntry): Promise<string> {
    const a = (input ?? {}) as Record<string, any>;
    const reason = typeof a.reason === "string" ? a.reason.trim() : "";
    if (name === "get_history") {
      const hours = Math.min(168, Math.max(1, Number(a.hours) || 24));
      return this.deps.history.hourly(String(a.room ?? ""), hours, this.timeZone, this.now());
    }
    if (!reason) throw new Error("Begründung fehlt.");
    if (name === "set_room_lead") {
      const [key, rs] = this.findPlanRoom(String(a.room ?? ""));
      const lead = Math.round(Number(a.leadMinutes));
      if (!Number.isFinite(lead) || lead < 0 || lead > 240) throw new Error("Vorlauf muss zwischen 0 und 240 Minuten liegen.");
      const before = rs.leadMinutes ?? this.deps.scheduler.data.leadMinutes;
      this.deps.scheduler.setRoom(key, { ...rs, leadMinutes: lead });
      entry.changes.push({ room: key, what: `Vorlauf ${before} → ${lead} Min.`, reason });
      return `Vorlauf für ${key} ist jetzt ${lead} Minuten.`;
    }
    if (name === "set_room_schedule") {
      const [key, rs] = this.findPlanRoom(String(a.room ?? ""));
      const periods = (Array.isArray(a.periods) ? a.periods : []) as SchedulePeriod[];
      const next: RoomSchedule = { base: Number(a.base), periods, leadMinutes: rs.leadMinutes };
      validateRoomSchedule(next);
      this.checkRange(next.base, "Grundtemperatur");
      for (const p of periods) this.checkRange(p.temperature, `Zeitraum ${p.from}–${p.to}`);
      this.deps.scheduler.setRoom(key, next);
      const desc = [`sonst ${next.base} °C`, ...periods.map((p) => `${typeof p.days === "string" ? p.days : p.days.join(",")} ${p.from}–${p.to} ${p.temperature} °C`)].join(", ");
      entry.changes.push({ room: key, what: `Plan: ${desc}`, reason });
      return `Plan für ${key} gespeichert: ${desc}.`;
    }
    if (name === "set_room_target" && this.deps.setRoomTarget) {
      const t = Number(a.temperature);
      this.checkRange(t, "Temperatur");
      const msg = await this.deps.setRoomTarget(String(a.room ?? ""), t);
      entry.changes.push({ room: String(a.room), what: `vorübergehend ${t} °C`, reason });
      return msg;
    }
    if (name === "resume_room" && this.deps.resumeRoom) {
      const msg = await this.deps.resumeRoom(String(a.room ?? ""));
      entry.changes.push({ room: String(a.room), what: "zurück auf Plan", reason });
      return msg;
    }
    throw new Error(`Unbekanntes Werkzeug ${name}.`);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private log(msg: string): void {
    (this.deps.log ?? ((s: string) => console.error(`[ki] ${s}`)))(msg);
  }
}

export function describeAiLog(data: AiData, count = 10, timeZone = "Europe/Berlin"): string {
  const fmt = new Intl.DateTimeFormat("de-DE", { timeZone, dateStyle: "short", timeStyle: "short" });
  const head =
    `KI-Manager ${data.enabled ? "AN" : "AUS"}, alle ${data.intervalMinutes} Minuten, Bereich ${data.minTemperature}–${data.maxTemperature} °C.\n` +
    `Wünsche: ${data.wishes || "–"}`;
  const entries = data.log.slice(-count).reverse();
  if (!entries.length) return `${head}\n\nNoch keine Durchläufe.`;
  const lines = entries.map((e) => {
    const changes = e.changes.map((c) => `\n    • ${c.room}: ${c.what} – ${c.reason}`).join("");
    return `- ${fmt.format(new Date(e.at))} (${e.trigger}): ${e.summary}${e.error ? ` [Fehler: ${e.error}]` : ""}${changes}`;
  });
  return `${head}\n\nLetzte Durchläufe:\n${lines.join("\n")}`;
}
