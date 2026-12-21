/**
 * Heizungs-Logik: liest Räume (Heizgruppen) aus dem Systemzustand und baut die
 * passenden Connect-API-Aufrufe (Kapitel 6.8.2 und 6.8.7 der Doku).
 */
import type { HcuClient } from "./hcu/client.js";
import type { Json, SystemState } from "./hcu/state.js";

export interface RoomProfile {
  index: string;
  name: string;
  active: boolean;
}

export interface HeatingRoom {
  id: string;
  name: string;
  actualTemperature: number | null;
  setPointTemperature: number | null;
  humidity: number | null;
  /** Höchste Ventilöffnung aller Thermostate im Raum, 0 bis 100 % */
  valvePosition: number | null;
  /** Schaltausgang (z. B. HmIP-MMR an thermischen Stellantrieben): true = heizt gerade, null = kein Schaltausgang */
  heatingOn: boolean | null;
  /** CO₂ in ppm (z. B. HmIP-WGTC) */
  co2: number | null;
  /** true: Thermostat ohne Heizungsgruppe, nur lesbar */
  standalone: boolean;
  windowState: string | null;
  controlMode: string | null;
  boost: boolean;
  party: boolean;
  minTemperature: number | null;
  maxTemperature: number | null;
  activeProfile: string | null;
  profiles: RoomProfile[];
  devices: Array<{ id: string; name: string; model: string; reachable: boolean | null; lowBattery: boolean | null }>;
}

export interface HomeClimate {
  absenceType: string | null;
  absenceEndTime: string | null;
  ecoTemperature: number | null;
  coolingEnabled: boolean | null;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function channelOf(state: SystemState, ref: Json): Json | undefined {
  return state.devices[ref?.deviceId]?.functionalChannels?.[String(ref?.channelIndex)];
}

export function heatingRooms(state: SystemState): HeatingRoom[] {
  const rooms: HeatingRoom[] = [];
  for (const group of Object.values(state.groups)) {
    if (group?.type !== "HEATING") continue;
    const channels = (group.channels ?? []).map((ref: Json) => channelOf(state, ref)).filter(Boolean) as Json[];

    let actual = num(group.actualTemperature);
    let humidity = num(group.humidity);
    const valves: number[] = [];
    const switches: boolean[] = [];
    for (const ch of channels) {
      if (typeof ch.on === "boolean") switches.push(ch.on);
      actual ??= num(ch.actualTemperature) ?? num(ch.valveActualTemperature);
      humidity ??= num(ch.humidity);
      const v = num(ch.valvePosition);
      if (v !== null) valves.push(v);
    }

    const deviceIds: string[] = [...new Set<string>((group.channels ?? []).map((ref: Json) => ref.deviceId as string))];
    const devices = deviceIds
      .map((id) => state.devices[id])
      .filter(Boolean)
      .map((d: Json) => {
        const base: Json = d.functionalChannels?.["0"] ?? {};
        return {
          id: d.id,
          name: d.label || d.modelType || d.id,
          model: d.modelType ?? d.type ?? "",
          reachable: typeof base.unreach === "boolean" ? !base.unreach : null,
          lowBattery: typeof base.lowBat === "boolean" ? base.lowBat : null,
        };
      });

    const profiles: RoomProfile[] = Object.values(group.profiles ?? {})
      .filter((p: any) => p?.enabled !== false && p?.visible !== false)
      .map((p: any) => ({
        index: p.index,
        name: p.name || (p.index === "PROFILE_1" ? "Standard" : p.index),
        active: p.index === group.activeProfile,
      }))
      .sort((a, b) => a.index.localeCompare(b.index));

    rooms.push({
      id: group.id,
      name: (group.label || group.id).trim(),
      actualTemperature: actual,
      setPointTemperature: num(group.setPointTemperature),
      humidity,
      valvePosition: valves.length ? Math.round(Math.max(...valves) * 100) : null,
      heatingOn: switches.length ? switches.some(Boolean) : null,
      co2: null,
      standalone: false,
      windowState: group.windowState ?? null,
      controlMode: group.controlMode ?? null,
      boost: group.boostMode === true,
      party: group.partyMode === true,
      minTemperature: num(group.minTemperature),
      maxTemperature: num(group.maxTemperature),
      activeProfile: group.activeProfile ?? null,
      profiles,
      devices,
    });
  }
  rooms.push(...standaloneThermostats(state));
  return rooms.sort((a, b) => a.name.localeCompare(b.name, "de"));
}

const isThermostatChannel = (ch: Json) => /^WALL_MOUNTED_THERMOSTAT/.test(ch?.functionalChannelType ?? "");

/**
 * Wandthermostate, die (noch) in keiner Heizungsgruppe sind. Sie regeln lokal und
 * werden hier nur lesend als Raum angezeigt, benannt nach ihrem Raum (META-Gruppe).
 */
function standaloneThermostats(state: SystemState): HeatingRoom[] {
  const inHeatingGroup = new Set<string>();
  for (const g of Object.values(state.groups)) {
    if (g?.type !== "HEATING") continue;
    for (const ref of g.channels ?? []) inHeatingGroup.add(ref.deviceId);
  }
  const roomOf = new Map<string, string>();
  for (const g of Object.values(state.groups)) {
    if (g?.type !== "META") continue;
    for (const ref of g.channels ?? []) roomOf.set(ref.deviceId, String(g.label ?? "").trim());
  }
  const out: HeatingRoom[] = [];
  for (const d of Object.values(state.devices) as Json[]) {
    if (!d || inHeatingGroup.has(d.id)) continue;
    const channels = Object.values(d.functionalChannels ?? {}) as Json[];
    const th = channels.find(isThermostatChannel);
    if (!th) continue;
    const sw = channels.find((c) => c.functionalChannelType === "INTERNAL_SWITCH_CHANNEL");
    const base: Json = d.functionalChannels?.["0"] ?? {};
    const valve = num(sw?.valvePosition);
    out.push({
      id: d.id,
      name: roomOf.get(d.id) || d.label || d.id,
      actualTemperature: num(th.actualTemperature),
      setPointTemperature: num(th.setPointTemperature),
      humidity: num(th.humidity),
      valvePosition: valve === null ? null : Math.round(valve * 100),
      heatingOn: null,
      co2: num(th.carbonDioxideConcentration),
      standalone: true,
      windowState: null,
      controlMode: null,
      boost: false,
      party: false,
      minTemperature: null,
      maxTemperature: null,
      activeProfile: null,
      profiles: [],
      devices: [
        {
          id: d.id,
          name: d.label || d.modelType || d.id,
          model: d.modelType ?? d.type ?? "",
          reachable: typeof base.unreach === "boolean" ? !base.unreach : null,
          lowBattery: typeof base.lowBat === "boolean" ? base.lowBat : null,
        },
      ],
    });
  }
  return out;
}

export function homeClimate(state: SystemState): HomeClimate {
  const ic: Json = state.home?.functionalHomes?.INDOOR_CLIMATE ?? {};
  return {
    absenceType: ic.absenceType ?? null,
    absenceEndTime: ic.absenceEndTime ?? null,
    ecoTemperature: num(ic.ecoTemperature),
    coolingEnabled: typeof ic.coolingEnabled === "boolean" ? ic.coolingEnabled : null,
  };
}

/** Urlaub oder Eco, die den Heizplan aussetzen; null im Normalbetrieb. */
export function absenceOverride(state: SystemState | null): { mode: "vacation" | "eco"; temp: number | null; until: string | null } | null {
  if (!state) return null;
  const ic: Json = state.home?.functionalHomes?.INDOOR_CLIMATE ?? {};
  const vm: Json = (state.home as Json)?.vacationMode ?? {};
  const type: string | null = ic.absenceType ?? null;
  const vacation = type === "VACATION" || vm.vacationModeActive === true;
  if (!vacation && (!type || type === "NOT_ABSENT" || type === "PARTY")) return null;
  let until: string | null = null;
  const m = /^(\d{4})_(\d{2})_(\d{2}) (\d{2}):(\d{2})$/.exec(String(ic.absenceEndTime ?? ""));
  if (m && Number(m[1]) < 2100) {
    // Ortszeit Berlin -> ISO
    const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    const p = Object.fromEntries(
      new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
        .formatToParts(new Date(guess))
        .map((x) => [x.type, x.value]),
    );
    const asLocal = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
    until = new Date(guess - (asLocal - guess)).toISOString();
  }
  return vacation
    ? { mode: "vacation", temp: num(vm.setPointTemperature) ?? num(ic.lastVacationTemperature), until }
    : { mode: "eco", temp: num(ic.ecoTemperature), until };
}

/** Findet einen Raum über ID oder Namen (ohne Groß-/Kleinschreibung, auch Teilnamen). */
export function findRoom(state: SystemState, query: string): HeatingRoom {
  const rooms = heatingRooms(state);
  if (rooms.length === 0) {
    throw new Error("Es gibt noch keine Heizräume. Lege Räume an und lerne Thermostate in der Homematic IP App an.");
  }
  const q = query.trim().toLowerCase();
  const exact = rooms.find((r) => r.id === query || r.name.toLowerCase() === q);
  if (exact) return exact;
  const partial = rooms.filter((r) => r.name.toLowerCase().includes(q));
  if (partial.length === 1) return partial[0];
  const names = rooms.map((r) => r.name).join(", ");
  if (partial.length > 1) {
    throw new Error(`"${query}" passt auf mehrere Räume (${partial.map((r) => r.name).join(", ")}). Bitte genauer angeben.`);
  }
  throw new Error(`Raum "${query}" nicht gefunden. Vorhandene Räume: ${names}`);
}

/**
 * Wandelt "2026-12-24 18:00", "2026-12-24T18:00" oder "24.12.2026 18:00" in das
 * HCU-Format "yyyy_MM_dd HH:mm" um. Zeiten gelten in der Zeitzone der HCU.
 */
export function toHcuTime(input: string): string {
  const s = input.trim();
  let m = s.match(/^(\d{4})[-_](\d{2})[-_](\d{2})[ T](\d{2}):(\d{2})/);
  if (m) return `${m[1]}_${m[2]}_${m[3]} ${m[4]}:${m[5]}`;
  m = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4}),? (\d{1,2}):(\d{2})$/);
  if (m) return `${m[3]}_${m[2].padStart(2, "0")}_${m[1].padStart(2, "0")} ${m[4].padStart(2, "0")}:${m[5]}`;
  throw new Error(`Zeit "${input}" nicht verstanden. Format: JJJJ-MM-TT HH:MM`);
}

export function roundToHalf(t: number): number {
  return Math.round(t * 2) / 2;
}

export class HeatingService {
  constructor(private readonly hcu: HcuClient) {}

  private get state() {
    return this.hcu.state;
  }

  /** Findet einen Raum, der eine Heizungsgruppe hat (nur die lässt sich über die Connect API steuern). */
  private groupRoom(query: string): HeatingRoom {
    const room = findRoom(this.state, query);
    if (room.standalone) {
      throw new Error(
        `${room.name} hat noch keine Heizungsgruppe in der HCU. Das Thermostat regelt lokal und kann deshalb noch nicht ferngesteuert werden. ` +
          "Bitte in der Homematic IP App für den Raum das Raumklima/Heizen einrichten.",
      );
    }
    return room;
  }

  async setTemperature(roomQuery: string, temperature: number): Promise<{ room: HeatingRoom; temperature: number }> {
    const room = this.groupRoom(roomQuery);
    const t = roundToHalf(temperature);
    const min = room.minTemperature ?? 5;
    const max = room.maxTemperature ?? 30;
    if (t < min || t > max) {
      throw new Error(`${t} °C liegt außerhalb des erlaubten Bereichs für ${room.name} (${min} bis ${max} °C).`);
    }
    await this.hcu.systemRequest("/hmip/group/heating/setSetPointTemperature", { groupId: room.id, setPointTemperature: t });
    return { room, temperature: t };
  }

  async setControlMode(roomQuery: string, mode: "AUTOMATIC" | "MANUAL"): Promise<HeatingRoom> {
    const room = this.groupRoom(roomQuery);
    await this.hcu.systemRequest("/hmip/group/heating/setControlMode", { groupId: room.id, controlMode: mode });
    return room;
  }

  async setProfile(roomQuery: string, profile: string): Promise<{ room: HeatingRoom; profile: RoomProfile }> {
    const room = this.groupRoom(roomQuery);
    const p = profile.trim().toLowerCase();
    const match =
      room.profiles.find((x) => x.index.toLowerCase() === p || x.name.toLowerCase() === p) ??
      (/^[1-6]$/.test(p) ? room.profiles.find((x) => x.index === `PROFILE_${p}`) : undefined);
    if (!match) {
      const list = room.profiles.map((x) => `${x.name} (${x.index})`).join(", ") || "keine";
      throw new Error(`Profil "${profile}" gibt es in ${room.name} nicht. Verfügbar: ${list}`);
    }
    await this.hcu.systemRequest("/hmip/group/heating/setActiveProfile", { groupId: room.id, profileIndex: match.index });
    return { room, profile: match };
  }

  async setBoost(roomQuery: string, on: boolean): Promise<HeatingRoom> {
    const room = this.groupRoom(roomQuery);
    await this.hcu.systemRequest("/hmip/group/heating/setBoost", { groupId: room.id, boost: on });
    return room;
  }

  async activateParty(roomQuery: string, temperature: number, endTime: string): Promise<HeatingRoom> {
    const room = this.groupRoom(roomQuery);
    const t = roundToHalf(temperature);
    if (t < 5 || t > 30) throw new Error("Temperatur muss zwischen 5 und 30 °C liegen.");
    await this.hcu.systemRequest("/hmip/group/heating/activatePartyMode", {
      groupId: room.id,
      temperature: t,
      endTime: toHcuTime(endTime),
    });
    return room;
  }

  /** Eco-/Abwesenheitsmodus für das ganze Zuhause. */
  async activateAbsence(opts: { minutes?: number; endTime?: string; startTime?: string }): Promise<string> {
    if (opts.startTime && opts.endTime) {
      await this.hcu.systemRequest("/hmip/home/heating/activateAbsenceWithFuturePeriod", {
        startTime: toHcuTime(opts.startTime),
        endTime: toHcuTime(opts.endTime),
      });
      return `Eco-Modus geplant von ${opts.startTime} bis ${opts.endTime}.`;
    }
    if (opts.endTime) {
      await this.hcu.systemRequest("/hmip/home/heating/activateAbsenceWithPeriod", { endTime: toHcuTime(opts.endTime) });
      return `Eco-Modus aktiv bis ${opts.endTime}.`;
    }
    if (opts.minutes) {
      await this.hcu.systemRequest("/hmip/home/heating/activateAbsenceWithDuration", { duration: Math.round(opts.minutes) });
      return `Eco-Modus aktiv für ${Math.round(opts.minutes)} Minuten.`;
    }
    await this.hcu.systemRequest("/hmip/home/heating/activateAbsencePermanent", {});
    return "Eco-Modus dauerhaft aktiv, bis er wieder ausgeschaltet wird.";
  }

  async deactivateAbsence(): Promise<void> {
    await this.hcu.systemRequest("/hmip/home/heating/deactivateAbsence", {});
  }

  async activateVacation(temperature: number, endTime: string, startTime?: string): Promise<string> {
    const t = roundToHalf(temperature);
    if (t < 5 || t > 30) throw new Error("Urlaubstemperatur muss zwischen 5 und 30 °C liegen.");
    if (startTime) {
      await this.hcu.systemRequest("/hmip/home/heating/activateFutureVacation", {
        temperature: t,
        startTime: toHcuTime(startTime),
        endTime: toHcuTime(endTime),
      });
      return `Urlaubsmodus mit ${t} °C geplant von ${startTime} bis ${endTime}.`;
    }
    await this.hcu.systemRequest("/hmip/home/heating/activateVacation", { temperature: t, endTime: toHcuTime(endTime) });
    return `Urlaubsmodus mit ${t} °C aktiv bis ${endTime}.`;
  }

  async deactivateVacation(): Promise<void> {
    await this.hcu.systemRequest("/hmip/home/heating/deactivateVacation", {});
  }
}
