/**
 * Anwesenheit pro Person (= angemeldetes Gerät). Die App meldet home/away/approaching.
 * Sind alle weg und die Wartezeit vorbei, senkt der Heizplan um dropC ab.
 * "approaching" (im Umkreis preheatKm) zählt als zu Hause, damit früh wieder geheizt wird.
 */
import { JsonStore } from "./store.js";

export type PresenceState = "home" | "away" | "approaching";

export interface PresenceSettings {
  /** Absenkung in °C, wenn alle weg sind (Fußbodenheizung: 1 bis 2) */
  dropC: number;
  /** Minuten, die alle weg sein müssen, bevor abgesenkt wird */
  waitMin: number;
  /** Umkreis in km, ab dem die App "approaching" meldet */
  preheatKm: number;
}

export interface PresenceData {
  people: Record<string, { state: PresenceState; since: string }>;
  settings: PresenceSettings;
}

export const DEFAULT_PRESENCE: PresenceData = {
  people: {},
  settings: { dropC: 1.5, waitMin: 120, preheatKm: 20 },
};

export class Presence {
  constructor(
    private readonly store: JsonStore<PresenceData>,
    private readonly now: () => number = Date.now,
  ) {}

  get data(): PresenceData {
    return this.store.get();
  }

  report(device: string, state: PresenceState): void {
    const cur = this.data.people[device];
    if (cur?.state === state) return;
    this.store.update({ people: { ...this.data.people, [device]: { state, since: new Date(this.now()).toISOString() } } });
  }

  updateSettings(patch: Partial<PresenceSettings>): PresenceSettings {
    const next = { ...this.data.settings, ...patch };
    if (!(next.dropC >= 0 && next.dropC <= 4)) throw new Error("Absenkung muss zwischen 0 und 4 °C liegen.");
    if (!(next.waitMin >= 0 && next.waitMin <= 720)) throw new Error("Wartezeit muss zwischen 0 und 720 Minuten liegen.");
    if (!(next.preheatKm >= 1 && next.preheatKm <= 200)) throw new Error("Umkreis muss zwischen 1 und 200 km liegen.");
    this.store.update({ settings: next });
    return next;
  }

  /** Aktuelle Absenkung in °C: nur wenn es Personen gibt, alle weg sind und die Wartezeit vorbei ist. */
  setback(): number {
    const people = Object.values(this.data.people);
    if (!people.length || people.some((p) => p.state !== "away")) return 0;
    const lastLeft = Math.max(...people.map((p) => Date.parse(p.since)));
    return this.now() - lastLeft >= this.data.settings.waitMin * 60_000 ? this.data.settings.dropC : 0;
  }
}
