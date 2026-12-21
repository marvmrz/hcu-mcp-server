/**
 * KI-Manager: Claude schaut regelmäßig auf Temperaturen, Ventile und Heizplan und
 * passt den Plan selbst an (z. B. Vorlauf pro Raum, Grundtemperaturen).
 *
 * Grenzen: Er ändert nur den Heizplan dieses Servers, nie Modi, Urlaub oder Geräte.
 * Temperaturen bleiben in einem festen Bereich, jede Änderung wird mit Begründung protokolliert.
 * Die Regelung selbst bleibt lokal: Fällt die KI aus, läuft der Plan unverändert weiter.
 */
import { analyzeRegulation, describeRegulation } from "./regulation.js";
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
  /** Vergleichsmessungen mit einem separaten Thermometer, um einen Offset zu erkennen */
  references?: Reference[];
  /** Vor Ort geklärt: Räume, die ohne eigenes Heizen warm werden (Wärme von außen); kein Fehler. */
  knownWarmRooms?: string[];
  /** Weitere geklärte Fakten vor Ort (Freitext) */
  knownFacts?: string;
}

export interface Reference {
  at: string;
  room: string;
  /** Was das Thermostat in dem Moment gemessen hat */
  thermostat: number;
  /** Was das Vergleichsthermometer zeigte */
  reference: number;
}

/** Empfehlung aus den Vergleichsmessungen eines Raums (letzte 30 Tage). */
export function offsetAdvice(refs: Reference[], room: string, now = Date.now()): { count: number; mean: number; spread: number; recommend: number | null } {
  const rs = refs.filter((r) => r.room.toLowerCase() === roomKey(room).toLowerCase() && now - Date.parse(r.at) < 30 * 86_400_000);
  if (!rs.length) return { count: 0, mean: 0, spread: 0, recommend: null };
  const diffs = rs.map((r) => r.reference - r.thermostat);
  const mean = Math.round((diffs.reduce((a, b) => a + b, 0) / diffs.length) * 10) / 10;
  const spread = Math.round((Math.max(...diffs) - Math.min(...diffs)) * 10) / 10;
  // Erst ab 2 Messungen, die zueinander passen, und einer Abweichung ab 0,5 °C
  const recommend = rs.length >= 2 && spread <= 1 && Math.abs(mean) >= 0.5 ? Math.round(mean * 2) / 2 : null;
  return { count: rs.length, mean, spread, recommend };
}

/** Am Thermostat eingestellter Offset eines Raums (z. B. HmIP-WGTC Kanal 3), sonst null. */
export function deviceOffset(state: SystemState, deviceIds: string[]): number | null {
  for (const id of deviceIds) {
    for (const ch of Object.values((state.devices[id]?.functionalChannels ?? {}) as Record<string, any>)) {
      if (/^WALL_MOUNTED_THERMOSTAT/.test(ch?.functionalChannelType ?? "") && typeof ch.temperatureOffset === "number") return ch.temperatureOffset;
    }
  }
  return null;
}

export const DEFAULT_AI: AiData = {
  enabled: false,
  intervalMinutes: 180,
  minTemperature: 16,
  maxTemperature: 23,
  wishes:
    "Fußbodenheizung, sehr träge. Schlafzimmer so kalt wie möglich (dort ist es immer zu warm). " +
    "Wohnräume tagsüber an Werktagen nicht warm, weil wir im Büro (Homeoffice) oder auf der Arbeit sind. " +
    "Bad morgens warm (vor allem der Boden, die Raumtemperatur ist dort zweitrangig).",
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
  humidity?: number | null;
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
        humidity: r.humidity ?? null,
      }));
    if (!fresh.length) return;
    const cutoff = now - HISTORY_DAYS * 86_400_000;
    const samples = [...this.store.get().samples.filter((s) => s.t >= cutoff), ...fresh];
    this.store.update({ samples });
  }

  get samples(): Sample[] {
    return this.store.get().samples;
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
- Temperatur-Offset (Thermostat misst systematisch falsch): Ohne Vergleichsmessung lässt sich das nicht sicher erkennen. Gibt es Vergleichsmessungen mit einer Empfehlung, nenne sie in der Zusammenfassung. Den Offset kannst du nicht selbst setzen, er wird in der Homematic-IP-App in den Einstellungen des Thermostats eingetragen.
- Bad und Dusche morgens: Entscheidend ist ein warmer Boden, nicht dass die Raumluft das Soll erreicht. Der Boden ist warm, wenn vor und im Zeitfenster lange genug (rund 1,5 Stunden volle Leistung) geheizt wurde. Fehlt das, verlängere den Vorlauf; erhöhe dort nicht das Soll, nur weil die Raumtemperatur es nicht erreicht.
- Was unter „Vor Ort geklärt“ steht, ist erledigt: nicht wieder als Problem melden oder prüfen lassen. Erwähne es höchstens, wenn sich etwas deutlich ändert.
- Wiederhole nicht in jedem Durchlauf dieselben Hinweise. Wenn sich seit dem letzten Durchlauf nichts Neues ergeben hat, genügt ein kurzer Satz.
- Regelgüte: Im Zustand steht pro Raum eine Auswertung der letzten 48 Stunden (wie gut das Thermostat sein Soll hält). Auffälligkeiten (zu warm, zu kalt, schwankt) nennst du in der Zusammenfassung mit einer konkreten Empfehlung. Was du über den Heizplan lösen kannst (Vorlauf, Grundtemperatur), machst du in kleinen Schritten. Was nur vor Ort geht (Stellantrieb, Verteiler, Wärmepumpe, Einstellungen in der Homematic-App), empfiehlst du nur.
- Schließe mit einer Zusammenfassung in 1 bis 3 Sätzen auf Deutsch, für den Haushalt verständlich.`;

const CHAT_PROMPT = `Du bist die Heizungs-Assistenz in der App eines Haushalts (Fußbodenheizung, träge).
Antworte kurz, freundlich und auf Deutsch, in ganzen Sätzen ohne Fachjargon.
Du kannst den Zustand lesen, den Verlauf ansehen, einen Raum vorübergehend wärmer oder kälter stellen und den Heizplan ändern.
Ändere nur, worum gebeten wird. Bei dauerhaften Planänderungen sag kurz, was du geändert hast. Weise darauf hin, dass Fußbodenheizung Stunden braucht, wenn das für die Erwartung wichtig ist.
Markdown (fett, kurze Listen) ist erlaubt, halte Antworten aber knapp.

Bad und Dusche morgens: Dort zählt ein warmer Boden, nicht die Raumtemperatur. Erreicht die Luft das Soll nicht, obwohl lange genug geheizt wurde, ist das in Ordnung.
Regelung: Im Zustand steht pro Raum, wie gut das Thermostat in den letzten 48 Stunden sein Soll gehalten hat. Fragt jemand, ob die Regelung passt, erkläre das anhand dieser Auswertung und des Verlaufs (get_history) in einfachen Worten und sag, was man tun kann. Bei weniger als einem Tag Messwerten sag ehrlich, dass die Aussage noch vorläufig ist.

Reaktionen: Du kannst mit dem Werkzeug react ein Emoji auf die letzte Nachricht setzen, wie in einem Messenger. Sparsam und passend, z. B. 👍 bei Bestätigung oder Dank, 😄 bei einem Witz, 🔥 wenn es wärmer werden soll, 🥶 bei „mir ist kalt“. Nicht bei jeder Nachricht. Eine Textantwort schreibst du trotzdem immer.
Wenn eine Nachricht mit „[Reaktion des Nutzers: …]“ endet, hat die Person so auf deine Nachricht reagiert.

Offset (Thermostat misst falsch): Ob ein Raum einen Offset braucht, lässt sich nur mit einem Vergleichsthermometer sicher sagen. Erkläre bei Bedarf so: Thermometer mitten in den Raum auf etwa 1 m Höhe legen, nicht neben das Thermostat, nicht in die Sonne, 15 Minuten warten, dann den Wert schicken. Am besten zweimal zu verschiedenen Tageszeiten, wenn die Heizung gerade nicht hochfährt. Jeden genannten Wert speicherst du mit record_reference. Ab zwei passenden Messungen mit mindestens 0,5 °C Abweichung empfiehlst du einen Offset (positiv, wenn es im Raum wärmer ist als das Thermostat anzeigt). Eintragen muss die Person ihn in der Homematic-IP-App in den Einstellungen des Thermostats; du kannst ihn nicht selbst setzen.`;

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
  /** Emoji-Reaktion des laufenden Chats */
  private reaction: string | null = null;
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

  update(
    patch: Partial<Pick<AiData, "enabled" | "intervalMinutes" | "wishes" | "minTemperature" | "maxTemperature" | "knownWarmRooms" | "knownFacts">>,
  ): AiData {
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
  async chat(
    history: Array<{ role: "user" | "assistant"; text: string; reaction?: string }>,
    device: string,
  ): Promise<{ reply: string; actions: Array<{ summary: string }>; reaction: string | null }> {
    const state = this.deps.getState();
    if (!state) throw new Error("Keine Verbindung zur HCU.");
    if (!this.hasKey) throw new Error("Kein Claude-API-Schlüssel hinterlegt (HCUweb > Plugin-Einstellungen).");
    const turns = history.filter((m) => m.text?.trim()).slice(-20);
    if (!turns.length || turns.at(-1)!.role !== "user") throw new Error("Die letzte Nachricht muss von dir sein.");
    const entry: AiLogEntry = { at: new Date(this.now()).toISOString(), trigger: `Chat (${device})`, summary: "", changes: [] };
    const withReaction = (m: { text: string; reaction?: string }) =>
      m.reaction ? `${m.text}\n[Reaktion des Nutzers: ${m.reaction}]` : m.text;
    const messages: BetaMessageParam[] = turns.map((m, i) => ({
      role: m.role,
      content: i === 0 && m.role === "user" ? `${this.briefing(state)}\n\n---\nNachricht von ${device}:\n${m.text}` : withReaction(m),
    }));
    this.reaction = null;
    if (messages[0].role !== "user") messages.unshift({ role: "user", content: this.briefing(state) });
    const reply = await this.loop(CHAT_PROMPT, messages, this.chatTools(), entry);
    entry.summary = reply.slice(0, 300) || "Chat";
    if (entry.changes.length) this.deps.store.update({ log: [...this.data.log, entry].slice(-200) });
    return { reply: reply || "Erledigt.", actions: entry.changes.map((c) => ({ summary: `${c.room}: ${c.what}` })), reaction: this.reaction };
  }

  /** Verlauf aller Räume (15-Minuten-Werte, 7 Tage) */
  get samples(): Sample[] {
    return this.deps.history.samples;
  }

  private chatTools(): BetaTool[] {
    return [
      ...this.tools(),
      {
        name: "react",
        description: "Setzt ein Emoji als Reaktion auf die letzte Nachricht der Person (wie im Messenger). Sparsam verwenden.",
        input_schema: { type: "object", properties: { emoji: { type: "string", description: "Genau ein Emoji" } }, required: ["emoji"] },
      },
      {
        name: "record_reference",
        description:
          "Speichert eine Vergleichsmessung: Was ein separates Thermometer im Raum gerade zeigt. Daraus ergibt sich, ob das Thermostat einen Offset braucht. Gibt die bisherige Auswertung zurück.",
        input_schema: {
          type: "object",
          properties: { room: { type: "string" }, temperature: { type: "number", description: "Wert des Vergleichsthermometers in °C" } },
          required: ["room", "temperature"],
        },
      },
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
          `Luftfeuchte ${r.humidity ?? "–"} %, Modus ${r.controlMode ?? "–"}${r.boost ? ", Boost" : ""}` +
          (() => {
            const off = deviceOffset(state, r.devices.map((d) => d.id));
            const adv = offsetAdvice(this.data.references ?? [], r.name, this.now());
            const parts = [off !== null ? `Offset am Thermostat ${off} °C` : null];
            if (adv.count) {
              parts.push(
                `${adv.count} Vergleichsmessung(en), Raum im Mittel ${adv.mean > 0 ? "+" : ""}${adv.mean} °C gegenüber Thermostat` +
                  (adv.recommend !== null ? `, Empfehlung Offset ${adv.recommend > 0 ? "+" : ""}${adv.recommend} °C` : ", noch keine Empfehlung"),
              );
            }
            const t = parts.filter(Boolean).join("; ");
            return t ? `, ${t}` : "";
          })(),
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
      "Vor Ort geklärt (nicht erneut als Fehler melden oder prüfen lassen):",
      ...(this.data.knownWarmRooms?.length
        ? [`- Wärme von außen, Stellantriebe schließen (geprüft): ${this.data.knownWarmRooms.join(", ")}. Dass diese Räume über dem Soll liegen, ist bekannt.`]
        : []),
      this.data.knownFacts ? `- ${this.data.knownFacts}` : this.data.knownWarmRooms?.length ? "" : "- nichts",
      "",
      `Erlaubter Temperaturbereich für den Plan: ${this.data.minTemperature} bis ${this.data.maxTemperature} °C.`,
      "",
      "Räume jetzt:",
      ...rooms,
      "",
      "Regelgüte der letzten 48 Stunden:",
      describeRegulation(
        heatingRooms(state)
          .filter((r) => !r.standalone)
          .map((r) => analyzeRegulation(this.deps.history.samples, r.name, 48, this.now(), this.data.knownWarmRooms)),
      ) || "- keine Daten",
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
    if (name === "react") {
      const e = String(a.emoji ?? "").trim();
      if (!e || [...e].length > 4) throw new Error("Bitte genau ein Emoji.");
      this.reaction = e;
      return "Reaktion gesetzt.";
    }
    if (name === "record_reference") {
      const state = this.deps.getState();
      if (!state) throw new Error("Keine Verbindung zur HCU.");
      const room = heatingRooms(state).find((r) => roomKey(r.name).toLowerCase() === roomKey(String(a.room ?? "")).toLowerCase());
      if (!room || room.actualTemperature === null) throw new Error(`Raum ${a.room} nicht gefunden oder ohne Messwert.`);
      const ref = Number(a.temperature);
      if (!(ref > 0 && ref < 40)) throw new Error("Unplausibler Wert.");
      const refs = [...(this.data.references ?? []), { at: new Date(this.now()).toISOString(), room: roomKey(room.name), thermostat: room.actualTemperature, reference: ref }].slice(-100);
      this.deps.store.update({ references: refs });
      const adv = offsetAdvice(refs, room.name, this.now());
      return (
        `Gespeichert: Thermostat ${room.actualTemperature} °C, Vergleich ${ref} °C. ${adv.count} Messung(en), im Mittel ${adv.mean > 0 ? "+" : ""}${adv.mean} °C, Streuung ${adv.spread} °C. ` +
        (adv.recommend !== null
          ? `Empfehlung: Offset ${adv.recommend > 0 ? "+" : ""}${adv.recommend} °C.`
          : adv.count < 2
            ? "Für eine Empfehlung braucht es noch eine Messung zu einer anderen Tageszeit."
            : Math.abs(adv.mean) < 0.5
              ? "Abweichung unter 0,5 °C, kein Offset nötig."
              : "Messungen streuen zu stark, bitte nochmal messen.")
      );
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
