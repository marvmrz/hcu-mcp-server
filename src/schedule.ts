/**
 * Eigener Heizplan im Server.
 *
 * Die Connect API kann Zeitprofile der HCU nicht bearbeiten, nur Temperaturen setzen.
 * Deshalb liegt der Zeitplan hier und der Server setzt zu den Zeiten die Solltemperatur.
 * In der HCU bleibt ein einfaches Grundprofil als Rückfallebene, falls der Server ausfällt.
 *
 * Regeln:
 * - Nur Räume im Modus Automatik werden gesteuert. Manuell heißt: Finger weg.
 * - Bei Boost, Party, Eco/Abwesenheit oder Urlaub greift der Plan nicht.
 * - Ändert jemand die Temperatur am Thermostat oder in der App, bleibt das bis zum
 *   nächsten Wechsel im Plan so.
 * - Fußbodenheizung ist träge: Aufheizen beginnt um die Vorlaufzeit früher.
 */
import { JsonStore } from "./store.js";
import { heatingRooms, homeClimate, roundToHalf, type HeatingRoom } from "./heating.js";
import type { SystemState } from "./hcu/state.js";

export const DAY_KEYS = ["mo", "di", "mi", "do", "fr", "sa", "so"] as const;
export type DayKey = (typeof DAY_KEYS)[number];
export type DayPreset = "täglich" | "werktags" | "wochenende";

export interface SchedulePeriod {
  days: DayPreset | DayKey[];
  /** "HH:MM" */
  from: string;
  /** "HH:MM", darf vor from liegen (über Mitternacht) */
  to: string;
  temperature: number;
}

export interface RoomSchedule {
  /** Temperatur außerhalb aller Zeiträume */
  base: number;
  periods: SchedulePeriod[];
  /** Vorlauf in Minuten für diesen Raum, sonst der allgemeine Wert */
  leadMinutes?: number;
  /** So viele Minuten vor einer Absenkung schon aufhören (fest); sonst automatisch aus dem Auskühlen */
  stopEarlyMinutes?: number;
}

export interface ScheduleData {
  enabled: boolean;
  /** Allgemeiner Vorlauf in Minuten (Fußbodenheizung: 60 bis 120) */
  leadMinutes: number;
  /** Schlüssel: Raumname ohne Leerzeichen am Rand */
  rooms: Record<string, RoomSchedule>;
}

export const DEFAULT_SCHEDULE: ScheduleData = { enabled: false, leadMinutes: 90, rooms: {} };

const WEEK = 7 * 1440;

export function parseTime(s: string): number {
  const m = s.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) throw new Error(`Uhrzeit "${s}" nicht verstanden. Format: HH:MM`);
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 24 || min > 59 || (h === 24 && min > 0)) throw new Error(`Uhrzeit "${s}" gibt es nicht.`);
  return h * 60 + min;
}

export function expandDays(days: SchedulePeriod["days"]): number[] {
  if (days === "täglich") return [0, 1, 2, 3, 4, 5, 6];
  if (days === "werktags") return [0, 1, 2, 3, 4];
  if (days === "wochenende") return [5, 6];
  return [...new Set(days.map((d) => DAY_KEYS.indexOf(d)).filter((i) => i >= 0))].sort();
}

/** Minute der Woche (Montag 00:00 = 0) in der angegebenen Zeitzone. */
export function minuteOfWeek(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const day = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(get("weekday"));
  return day * 1440 + Number(get("hour")) * 60 + Number(get("minute"));
}

function isActive(p: SchedulePeriod, m: number): boolean {
  const from = parseTime(p.from);
  let to = parseTime(p.to);
  if (to <= from) to += 1440;
  for (const d of expandDays(p.days)) {
    const start = d * 1440 + from;
    const end = d * 1440 + to;
    for (const x of [m, m + WEEK]) if (x >= start && x < end) return true;
  }
  return false;
}

/** Plan-Temperatur ohne Vorlauf: erster passender Zeitraum, sonst Grundtemperatur. */
export function plannedTemperature(rs: RoomSchedule, m: number): number {
  return rs.periods.find((p) => isActive(p, m))?.temperature ?? rs.base;
}

/**
 * Zieltemperatur mit Vorlauf: Steht innerhalb der Vorlaufzeit eine höhere Temperatur an,
 * gilt die schon jetzt. Absenken passiert pünktlich.
 */
export function targetTemperature(rs: RoomSchedule, m: number, leadMinutes: number, stopEarlyMinutes = 0): number {
  const now = plannedTemperature(rs, m);
  let target = now;
  // Träge Räume: vor einer Absenkung früher aufhören, höchstens ein Drittel des warmen Zeitraums
  const stop = rs.stopEarlyMinutes ?? stopEarlyMinutes;
  if (stop > 0) {
    const later = plannedTemperature(rs, (m + stop) % WEEK);
    if (later < target) {
      let len = 0;
      while (len < 1440 && plannedTemperature(rs, (m - len - 15 + WEEK) % WEEK) === target) len += 15;
      let ahead = 0;
      while (ahead < stop && plannedTemperature(rs, (m + ahead) % WEEK) === target) ahead += 15;
      const allowed = Math.floor((len + ahead) / 3 / 15) * 15;
      if (ahead <= Math.min(stop, allowed)) target = plannedTemperature(rs, (m + ahead) % WEEK);
    }
  }
  const lead = rs.leadMinutes ?? leadMinutes;
  // Vorlauf: nur für wärmere Zeiträume, die noch kommen (nicht für den laufenden)
  const warmer = (v: number) => (v > now ? Math.max(target, v) : target);
  for (let ahead = 15; ahead <= lead; ahead += 15) target = warmer(plannedTemperature(rs, (m + ahead) % WEEK));
  if (lead % 15 !== 0) target = warmer(plannedTemperature(rs, (m + lead) % WEEK));
  return target;
}

export function validateRoomSchedule(rs: RoomSchedule): void {
  const check = (t: number, what: string) => {
    if (!Number.isFinite(t) || t < 5 || t > 30) throw new Error(`${what}: ${t} °C liegt nicht zwischen 5 und 30 °C.`);
  };
  check(rs.base, "Grundtemperatur");
  for (const p of rs.periods) {
    parseTime(p.from);
    parseTime(p.to);
    if (p.from === p.to) throw new Error(`Zeitraum ${p.from}–${p.to} ist leer.`);
    if (expandDays(p.days).length === 0) throw new Error("Zeitraum ohne Wochentage.");
    check(p.temperature, `Zeitraum ${p.from}–${p.to}`);
  }
  if (rs.leadMinutes !== undefined && (rs.leadMinutes < 0 || rs.leadMinutes > 360)) {
    throw new Error("Vorlauf muss zwischen 0 und 360 Minuten liegen.");
  }
}

export const roomKey = (name: string) => name.trim();

export interface SchedulerDeps {
  store: JsonStore<ScheduleData>;
  getState: () => SystemState | null;
  setTemperature: (roomId: string, temperature: number) => Promise<void>;
  timeZone?: string;
  now?: () => Date;
  /** Wie lange eine Handänderung höchstens gilt (Standard 4 h) */
  overrideMinutes?: number;
  /** Wie lange nach Einschalten/Rückkehr in Automatik Abweichungen sofort korrigiert werden (Standard 10 min) */
  graceMinutes?: number;
  /** Absenkung in °C, die gerade gilt (z. B. alle sind weg); 0 = keine */
  setback?: () => number;
  /** Automatisch früher aufhören (Minuten) je Raum, aus dem gemessenen Auskühlen */
  stopEarly?: (room: string) => number;
  log?: (msg: string) => void;
}

export interface RoomStatus {
  room: string;
  status: string;
  target: number | null;
}

export class Scheduler {
  /** Zuletzt vom Plan gesetzte Temperatur pro Raum-ID */
  private applied = new Map<string, number>();
  /** Seit wann eine Handänderung gilt */
  private overrideSince = new Map<string, number>();
  /** Bis wann Abweichungen sofort korrigiert werden (nach Einschalten oder Rückkehr in Automatik) */
  private graceUntil = new Map<string, number>();
  /** Räume, die beim letzten Durchlauf pausiert waren */
  private paused = new Set<string>();
  private enabledAt = 0;
  private timer: NodeJS.Timeout | null = null;
  private lastStatus: RoomStatus[] = [];
  private readonly timeZone: string;

  constructor(private readonly deps: SchedulerDeps) {
    this.timeZone = deps.timeZone ?? "Europe/Berlin";
  }

  get data(): ScheduleData {
    return this.deps.store.get();
  }

  get status(): RoomStatus[] {
    return this.lastStatus;
  }

  start(intervalMs = 60_000): void {
    this.stop();
    this.timer = setInterval(() => void this.tick().catch((e) => this.log(`Fehler: ${e?.message ?? e}`)), intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  setEnabled(enabled: boolean, leadMinutes?: number): ScheduleData {
    if (leadMinutes !== undefined && (leadMinutes < 0 || leadMinutes > 360)) {
      throw new Error("Vorlauf muss zwischen 0 und 360 Minuten liegen.");
    }
    this.applied.clear();
    this.overrideSince.clear();
    if (enabled) this.enabledAt = this.nowMs();
    return this.deps.store.update({ enabled, ...(leadMinutes !== undefined ? { leadMinutes } : {}) });
  }

  setRoom(name: string, rs: RoomSchedule): ScheduleData {
    validateRoomSchedule(rs);
    const rooms = { ...this.data.rooms, [roomKey(name)]: rs };
    return this.deps.store.update({ rooms });
  }

  removeRoom(name: string): boolean {
    const key = roomKey(name);
    if (!(key in this.data.rooms)) return false;
    const rooms = { ...this.data.rooms };
    delete rooms[key];
    this.deps.store.update({ rooms });
    return true;
  }

  /** Ein Durchlauf: setzt, wo nötig, die Solltemperaturen. */
  async tick(): Promise<RoomStatus[]> {
    const data = this.data;
    const state = this.deps.getState();
    const result: RoomStatus[] = [];
    if (!data.enabled || !state) {
      this.lastStatus = result;
      return result;
    }
    const now = this.nowMs();
    const m = minuteOfWeek(new Date(now), this.timeZone);
    const graceMs = (this.deps.graceMinutes ?? 10) * 60_000;
    const overrideMs = (this.deps.overrideMinutes ?? 240) * 60_000;
    const climate = homeClimate(state);
    const homeAway = climate.absenceType && climate.absenceType !== "NOT_ABSENT";
    const rooms = heatingRooms(state).filter((r) => !r.standalone);
    // Springen mehrere Räume gleichzeitig vom Plan auf denselben Wert, war das die HCU (Profil, Tageswechsel), keine Hand.
    const jumps = new Map<number, number>();
    for (const r of rooms) {
      const prevApplied = this.applied.get(r.id);
      if (prevApplied !== undefined && r.setPointTemperature !== null && r.setPointTemperature !== prevApplied && !this.overrideSince.has(r.id)) {
        jumps.set(r.setPointTemperature, (jumps.get(r.setPointTemperature) ?? 0) + 1);
      }
    }
    const profileJump = (r: HeatingRoom) => (jumps.get(r.setPointTemperature ?? NaN) ?? 0) >= 3 && !this.overrideSince.has(r.id);

    for (const [key, rs] of Object.entries(data.rooms)) {
      const room = rooms.find((r) => roomKey(r.name).toLowerCase() === key.toLowerCase());
      if (!room) {
        result.push({ room: key, status: "Raum nicht gefunden", target: null });
        continue;
      }
      const target = this.targetFor(room, rs, m);
      const skip = this.skipReason(room, homeAway ? climate.absenceType : null);
      if (skip) {
        this.applied.delete(room.id);
        this.overrideSince.delete(room.id);
        this.paused.add(room.id);
        result.push({ room: key, status: skip, target });
        continue;
      }
      if (this.paused.delete(room.id)) this.graceUntil.set(room.id, now + graceMs);
      // Nach Einschalten oder Rückkehr in Automatik springt die HCU oft noch auf ihr Profil:
      // solche Sprünge sind keine Handänderung.
      const inGrace = now < (this.graceUntil.get(room.id) ?? 0) || now < this.enabledAt + graceMs;
      const prev = this.applied.get(room.id);
      const current = room.setPointTemperature;
      if (current === target) {
        this.applied.set(room.id, target);
        this.overrideSince.delete(room.id);
        result.push({ room: key, status: "nach Plan", target });
        continue;
      }
      if (prev === target && !inGrace && !profileJump(room)) {
        // Plan unverändert, aber jemand hat die Temperatur geändert: eine Weile respektieren.
        const since = this.overrideSince.get(room.id) ?? now;
        this.overrideSince.set(room.id, since);
        if (now - since < overrideMs) {
          const left = Math.ceil((overrideMs - (now - since)) / 60_000);
          result.push({
            room: key,
            status: `von Hand auf ${current} °C geändert, gilt bis zum nächsten Wechsel, höchstens noch ${left} Min.`,
            target,
          });
          continue;
        }
      }
      await this.deps.setTemperature(room.id, target);
      this.applied.set(room.id, target);
      this.overrideSince.delete(room.id);
      this.log(`${key}: ${current ?? "–"} → ${target} °C`);
      result.push({ room: key, status: `auf ${target} °C gesetzt`, target });
    }
    this.lastStatus = result;
    return result;
  }

  /** Minuten "früher aus" für einen Raum (automatisch), 0 wenn unbekannt */
  stopFor(room: string): number {
    try {
      return Math.max(0, Math.min(180, this.deps.stopEarly?.(roomKey(room)) ?? 0));
    } catch {
      return 0;
    }
  }

  private nowMs(): number {
    return (this.deps.now?.() ?? new Date()).getTime();
  }

  /** Zieltemperatur inkl. Absenkung bei Abwesenheit (nie unter 16 °C, außer der Plan liegt schon darunter). */
  private targetFor(room: HeatingRoom, rs: RoomSchedule, m: number): number {
    const planned = targetTemperature(rs, m, this.data.leadMinutes, this.stopFor(room.name));
    const drop = this.deps.setback?.() ?? 0;
    const t = drop > 0 ? Math.max(planned - drop, Math.min(planned, 16)) : planned;
    return this.clamp(room, t);
  }

  /** Raum wieder dem Plan folgen lassen (Handänderung verwerfen). */
  resume(roomId: string): void {
    this.applied.delete(roomId);
    this.overrideSince.delete(roomId);
    this.graceUntil.set(roomId, this.nowMs() + (this.deps.graceMinutes ?? 10) * 60_000);
  }

  /** Bis wann eine Handänderung gilt (ISO), sonst null. */
  overrideUntil(roomName: string): string | null {
    const st = this.lastStatus.find((x) => x.room.toLowerCase() === roomKey(roomName).toLowerCase());
    if (!st || !st.status.startsWith("von Hand")) return null;
    const rs = this.data.rooms[st.room];
    const now = this.nowMs();
    const m0 = minuteOfWeek(new Date(now), this.timeZone);
    const limit = now + (this.deps.overrideMinutes ?? 240) * 60_000;
    // nächster Wechsel im Plan (in 5-Minuten-Schritten)
    const stop = this.stopFor(st.room);
    const cur = targetTemperature(rs, m0, this.data.leadMinutes, stop);
    for (let step = 5; step * 60_000 < limit - now; step += 5) {
      if (targetTemperature(rs, (m0 + step) % (7 * 1440), this.data.leadMinutes, stop) !== cur) {
        return new Date(Math.min(limit, now + step * 60_000)).toISOString();
      }
    }
    // Startzeitpunkt der Handänderung ist nicht öffentlich: obere Grenze ab jetzt
    return new Date(limit).toISOString();
  }

  /** Zeiträume des heutigen Tages (ohne Vorlauf) für einen Raum. */
  today(roomName: string): Array<{ from: string; to: string; temp: number }> {
    const key = Object.keys(this.data.rooms).find((k) => k.toLowerCase() === roomKey(roomName).toLowerCase());
    if (!key) return [];
    const rs = this.data.rooms[key];
    const dayStart = Math.floor(minuteOfWeek(new Date(this.nowMs()), this.timeZone) / 1440) * 1440;
    const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
    const out: Array<{ from: string; to: string; temp: number }> = [];
    for (let m = 0; m < 1440; m += 5) {
      const t = plannedTemperature(rs, dayStart + m);
      const last = out.at(-1);
      if (last && last.temp === t) last.to = hhmm(m + 5 === 1440 ? 1440 : m + 5);
      else out.push({ from: hhmm(m), to: hhmm(m + 5), temp: t });
    }
    for (const o of out) if (o.to === "24:00") o.to = "00:00";
    return out;
  }

  /** Anstehende Änderungen der Zieltemperatur in den nächsten Stunden (mit Vorlauf). */
  upcoming(hours: number): Array<{ time: string; room: string; temperature: number; reason: string }> {
    const now = this.nowMs();
    const m0 = minuteOfWeek(new Date(now), this.timeZone);
    const out: Array<{ time: string; room: string; temperature: number; reason: string }> = [];
    for (const [room, rs] of Object.entries(this.data.rooms)) {
      const stop = this.stopFor(room);
      let cur = targetTemperature(rs, m0, this.data.leadMinutes, stop);
      for (let step = 5; step <= hours * 60; step += 5) {
        const m = (m0 + step) % (7 * 1440);
        const t = targetTemperature(rs, m, this.data.leadMinutes, stop);
        if (t !== cur) {
          const planned = plannedTemperature(rs, m);
          out.push({
            time: new Date(now + step * 60_000).toISOString(),
            room,
            temperature: t,
            reason:
              planned < t
                ? "Vorheizen (Fußbodenheizung ist träge)"
                : t > cur
                  ? "Heizplan: wärmer"
                  : planned > t
                    ? "Früher aus (Wohnung kühlt langsam ab)"
                    : "Heizplan: Absenkung",
          });
          cur = t;
        }
      }
    }
    return out.sort((a, b) => a.time.localeCompare(b.time));
  }

  private clamp(room: HeatingRoom, t: number): number {
    const min = room.minTemperature ?? 5;
    const max = room.maxTemperature ?? 30;
    return roundToHalf(Math.min(max, Math.max(min, t)));
  }

  private skipReason(room: HeatingRoom, absence: string | null): string | null {
    if (absence === "VACATION") return "Pause: Urlaubsmodus";
    if (absence === "PARTY") return "Pause: Party-Modus";
    if (absence) return "Pause: Eco/Abwesenheit";
    if (room.controlMode !== "AUTOMATIC") return "Pause: Raum steht auf Manuell";
    if (room.boost) return "Pause: Boost läuft";
    if (room.party) return "Pause: Party-Modus";
    return null;
  }

  private log(msg: string): void {
    (this.deps.log ?? ((s: string) => console.error(`[plan] ${s}`)))(msg);
  }
}

const DAY_NAMES_DE = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"];

export function describeDays(days: SchedulePeriod["days"]): string {
  if (typeof days === "string") return days.charAt(0).toUpperCase() + days.slice(1);
  return expandDays(days).map((i) => DAY_NAMES_DE[i]).join(", ");
}

export function describeSchedule(data: ScheduleData, status: RoomStatus[] = [], stopFor?: (room: string) => number): string {
  const lines = [
    `Heizplan ${data.enabled ? "AN" : "AUS"}, Vorlauf ${data.leadMinutes} Minuten (Aufheizen beginnt so viel früher).`,
  ];
  const names = Object.keys(data.rooms);
  if (names.length === 0) lines.push("Noch keine Räume im Plan.");
  for (const name of names) {
    const rs = data.rooms[name];
    const stop = rs.stopEarlyMinutes ?? stopFor?.(name) ?? 0;
    const lead =
      (rs.leadMinutes !== undefined ? `, Vorlauf ${rs.leadMinutes} Min.` : "") +
      (stop > 0 ? `, hört ${stop} Min. vor dem Absenken auf${rs.stopEarlyMinutes !== undefined ? " (fest)" : " (automatisch)"}` : "");
    lines.push(`\n${name}: sonst ${String(rs.base).replace(".", ",")} °C${lead}`);
    for (const p of rs.periods) {
      lines.push(`  - ${describeDays(p.days)} ${p.from}–${p.to}: ${String(p.temperature).replace(".", ",")} °C`);
    }
    const st = status.find((s) => s.room === name);
    if (st) lines.push(`  Jetzt: ${st.status}${st.target !== null ? ` (Ziel ${String(st.target).replace(".", ",")} °C)` : ""}`);
  }
  return lines.join("\n");
}
