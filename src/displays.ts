/**
 * Display-Helligkeit der Wandthermostate (z. B. HmIP-WGTC, Kanal BACKLIGHT_CHANNEL) per Zeitplan.
 * Nachts aus (0 %), morgens wieder an; werktags und am Wochenende eigene Uhrzeit.
 * Eine Änderung von Hand gilt bis zum nächsten Wechsel im Zeitplan.
 */
import type { HcuClient } from "./hcu/client.js";
import type { SystemState, Json } from "./hcu/state.js";
import { JsonStore } from "./store.js";
import { heatingRooms } from "./heating.js";
import { minuteOfWeek, parseTime, roomKey } from "./schedule.js";

export interface DisplaySchedule {
  enabled: boolean;
  offAt: string;
  onWeekday: string;
  onWeekend: string;
  /** Helligkeit tagsüber 0..1 */
  dayLevel: number;
  /** Raumnamen */
  rooms: string[];
}

export interface DisplayData {
  schedule: DisplaySchedule;
}

export const DEFAULT_DISPLAYS: DisplayData = {
  schedule: { enabled: true, offAt: "22:00", onWeekday: "08:00", onWeekend: "10:00", dayLevel: 0.75, rooms: ["Schlafzimmer"] },
};

export interface DisplayInfo {
  roomId: string | null;
  room: string;
  deviceId: string;
  channelIndex: number;
  level: number | null;
}

export function listDisplays(state: SystemState): DisplayInfo[] {
  const roomOf = new Map<string, string>();
  for (const g of Object.values(state.groups)) {
    if (g?.type !== "META") continue;
    for (const ref of g.channels ?? []) roomOf.set(ref.deviceId, roomKey(String(g.label ?? "")));
  }
  const heating = heatingRooms(state).filter((r) => !r.standalone);
  const out: DisplayInfo[] = [];
  for (const d of Object.values(state.devices) as Json[]) {
    for (const [idx, ch] of Object.entries((d.functionalChannels ?? {}) as Record<string, Json>)) {
      if (ch?.functionalChannelType !== "BACKLIGHT_CHANNEL") continue;
      const room = roomOf.get(d.id) ?? d.label ?? d.id;
      const level = ch.on === false ? 0 : typeof ch.dimLevel === "number" ? ch.dimLevel : null;
      out.push({
        roomId: heating.find((r) => roomKey(r.name).toLowerCase() === room.toLowerCase())?.id ?? null,
        room,
        deviceId: d.id,
        channelIndex: Number(idx),
        level,
      });
    }
  }
  return out.sort((a, b) => a.room.localeCompare(b.room, "de"));
}

/** Soll das Display zur Minute der Woche aus sein? */
export function isOff(s: DisplaySchedule, m: number): boolean {
  const day = Math.floor(m / 1440) % 7;
  const t = m % 1440;
  const off = parseTime(s.offAt);
  const on = parseTime(day < 5 ? s.onWeekday : s.onWeekend);
  return off > on ? t >= off || t < on : t >= off && t < on;
}

export class DisplayScheduler {
  private applied = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly deps: {
      store: JsonStore<DisplayData>;
      hcu: Pick<HcuClient, "systemRequest" | "state" | "isReady">;
      timeZone?: string;
      now?: () => number;
      log?: (m: string) => void;
    },
  ) {}

  get schedule(): DisplaySchedule {
    return this.deps.store.get().schedule;
  }

  start(intervalMs = 60_000): void {
    this.stop();
    this.timer = setInterval(() => void this.tick().catch((e) => this.log(`Fehler: ${e?.message ?? e}`)), intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  update(patch: Partial<DisplaySchedule>): DisplaySchedule {
    const next = { ...this.schedule, ...patch };
    for (const t of [next.offAt, next.onWeekday, next.onWeekend]) parseTime(t);
    if (!(next.dayLevel > 0 && next.dayLevel <= 1)) throw new Error("Helligkeit tagsüber muss zwischen 1 und 100 % liegen.");
    next.rooms = [...new Set(next.rooms.map(roomKey))];
    this.deps.store.update({ schedule: next });
    this.applied.clear();
    return next;
  }

  async setLevel(d: DisplayInfo, level: number): Promise<void> {
    if (!(level >= 0 && level <= 1)) throw new Error("Helligkeit muss zwischen 0 und 100 % liegen.");
    await this.deps.hcu.systemRequest("/hmip/device/control/setDimLevel", {
      deviceId: d.deviceId,
      channelIndex: d.channelIndex,
      dimLevel: Math.round(level * 100) / 100,
    });
  }

  async tick(): Promise<void> {
    const s = this.schedule;
    if (!s.enabled || !this.deps.hcu.isReady) return;
    const m = minuteOfWeek(new Date(this.deps.now?.() ?? Date.now()), this.deps.timeZone ?? "Europe/Berlin");
    const want = isOff(s, m) ? 0 : s.dayLevel;
    const wanted = new Set(s.rooms.map((r) => r.toLowerCase()));
    for (const d of listDisplays(this.deps.hcu.state)) {
      if (!wanted.has(d.room.toLowerCase())) continue;
      // Nur bei einem Wechsel im Zeitplan setzen; Änderungen von Hand bleiben bis dahin stehen.
      if (this.applied.get(d.deviceId) === want) continue;
      if (d.level !== want) {
        await this.setLevel(d, want);
        this.log(`${d.room}: Display ${Math.round(want * 100)} %`);
      }
      this.applied.set(d.deviceId, want);
    }
  }

  private log(msg: string): void {
    (this.deps.log ?? ((s: string) => console.error(`[display] ${s}`)))(msg);
  }
}
