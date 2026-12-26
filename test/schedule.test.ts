import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonStore } from "../src/store.js";
import {
  DEFAULT_SCHEDULE,
  Scheduler,
  minuteOfWeek,
  plannedTemperature,
  targetTemperature,
  validateRoomSchedule,
  type RoomSchedule,
  type ScheduleData,
} from "../src/schedule.js";
import type { SystemState } from "../src/hcu/state.js";

const at = (day: number, hh: number, mm = 0) => day * 1440 + hh * 60 + mm;

const living: RoomSchedule = {
  base: 19,
  periods: [
    { days: "werktags", from: "16:00", to: "22:00", temperature: 21 },
    { days: "wochenende", from: "08:00", to: "22:00", temperature: 21 },
  ],
};

describe("Planberechnung", () => {
  it("nimmt Zeitraum oder Grundtemperatur", () => {
    expect(plannedTemperature(living, at(0, 10))).toBe(19);
    expect(plannedTemperature(living, at(0, 17))).toBe(21);
    expect(plannedTemperature(living, at(5, 10))).toBe(21);
    expect(plannedTemperature(living, at(5, 22))).toBe(19);
  });

  it("heizt mit Vorlauf früher auf, senkt pünktlich ab", () => {
    expect(targetTemperature(living, at(0, 14, 29), 90)).toBe(19);
    expect(targetTemperature(living, at(0, 14, 30), 90)).toBe(21);
    expect(targetTemperature(living, at(0, 21, 59), 90)).toBe(21);
    expect(targetTemperature(living, at(0, 22), 90)).toBe(19);
  });

  it("kann über Mitternacht und über das Wochenende hinaus", () => {
    const night: RoomSchedule = { base: 20, periods: [{ days: ["so"], from: "22:00", to: "06:00", temperature: 17 }] };
    expect(plannedTemperature(night, at(6, 23))).toBe(17);
    expect(plannedTemperature(night, at(0, 5, 59))).toBe(17);
    expect(plannedTemperature(night, at(0, 6))).toBe(20);
    // Vorlauf über das Wochenende: Montag 05:00 geplant warm, Sonntag 23:00 mit 6 h Vorlauf
    const bath: RoomSchedule = { base: 21, periods: [{ days: ["mo"], from: "05:00", to: "07:00", temperature: 23 }] };
    expect(targetTemperature(bath, at(6, 23), 360)).toBe(23);
  });

  it("hört bei trägen Räumen vor der Absenkung früher auf (höchstens ein Drittel des Zeitraums)", () => {
    // Werktags 16–22 Uhr 21 °C: 120 Min früher aus -> ab 20:00 schon 19
    expect(targetTemperature(living, at(0, 19, 59), 90, 120)).toBe(21);
    expect(targetTemperature(living, at(0, 20), 90, 120)).toBe(19);
    // Bad 06–08: nur 40 Min (ein Drittel von 2 Std.)
    const bath: RoomSchedule = { base: 21, periods: [{ days: "täglich", from: "06:00", to: "08:00", temperature: 23 }] };
    expect(targetTemperature(bath, at(0, 7, 15), 0, 120)).toBe(23);
    expect(targetTemperature(bath, at(0, 7, 30), 0, 120)).toBe(21);
    // fester Wert im Raum hat Vorrang
    expect(targetTemperature({ ...living, stopEarlyMinutes: 0 }, at(0, 21), 90, 120)).toBe(21);
  });

  it("rechnet Minute der Woche in Berliner Zeit", () => {
    // Donnerstag 17.12.2026, 18:40 UTC = 19:40 in Berlin
    expect(minuteOfWeek(new Date("2026-12-17T18:40:00Z"), "Europe/Berlin")).toBe(at(3, 19, 40));
    // Sommerzeit: 1.7.2026 (Mittwoch) 10:00 UTC = 12:00
    expect(minuteOfWeek(new Date("2026-07-01T10:00:00Z"), "Europe/Berlin")).toBe(at(2, 12));
  });

  it("prüft Eingaben", () => {
    expect(() => validateRoomSchedule({ base: 40, periods: [] })).toThrow(/Grundtemperatur/);
    expect(() => validateRoomSchedule({ base: 20, periods: [{ days: "täglich", from: "25:00", to: "06:00", temperature: 20 }] })).toThrow(
      /Uhrzeit/,
    );
    expect(() => validateRoomSchedule({ base: 20, periods: [{ days: [], from: "05:00", to: "06:00", temperature: 20 }] })).toThrow(
      /Wochentage/,
    );
  });
});

function makeState(over: { setPoint?: number; mode?: string; absence?: string; boost?: boolean } = {}): SystemState {
  return {
    home: { functionalHomes: { INDOOR_CLIMATE: { absenceType: over.absence ?? "NOT_ABSENT", ecoTemperature: 17 } } },
    devices: {},
    groups: {
      g1: {
        id: "g1",
        type: "HEATING",
        label: "Wohnzimmer ",
        channels: [],
        actualTemperature: 21,
        setPointTemperature: over.setPoint ?? 19,
        controlMode: over.mode ?? "AUTOMATIC",
        boostMode: over.boost ?? false,
        partyMode: false,
        minTemperature: 5,
        maxTemperature: 30,
        profiles: {},
      },
    },
  } as unknown as SystemState;
}

function setup(state: () => SystemState, now: () => Date) {
  const store = new JsonStore<ScheduleData>(join(mkdtempSync(join(tmpdir(), "plan-")), "schedule.json"), DEFAULT_SCHEDULE);
  const calls: Array<[string, number]> = [];
  const s = new Scheduler({
    store,
    getState: state,
    setTemperature: async (id, t) => {
      calls.push([id, t]);
    },
    now,
    log: () => {},
  });
  return { s, calls, store };
}

describe("Scheduler", () => {
  // Montag 21.12.2026 17:00 Berlin = 16:00 UTC
  const monday17 = () => new Date("2026-12-21T16:00:00Z");

  it("tut nichts, solange der Plan aus ist", async () => {
    const { s, calls } = setup(() => makeState(), monday17);
    s.setRoom("Wohnzimmer", living);
    await s.tick();
    expect(calls).toEqual([]);
  });

  it("setzt die Zieltemperatur, respektiert danach Handänderungen höchstens 4 h", async () => {
    let state = makeState({ setPoint: 19 });
    let t = new Date("2026-12-21T16:00:00Z").getTime();
    const { s, calls } = setup(() => state, () => new Date(t));
    s.setRoom("wohnzimmer", living);
    s.setEnabled(true);
    await s.tick();
    expect(calls).toEqual([["g1", 21]]);
    state = makeState({ setPoint: 21 });
    t += 15 * 60_000; // nach der Schonfrist
    await s.tick();
    // jemand dreht am Thermostat
    state = makeState({ setPoint: 22.5 });
    const st = await s.tick();
    expect(calls.length).toBe(1);
    expect(st[0].status).toMatch(/von Hand/);
    t += 4 * 60 * 60_000; // 4 h später: noch im Abendzeitraum? 16:15 + 4 h = 20:15 Berlin, ja
    await s.tick();
    expect(calls).toEqual([["g1", 21], ["g1", 21]]);
  });

  it("wertet gleichzeitigen Sprung mehrerer Räume (HCU-Profil) nicht als Handänderung", async () => {
    const multi = (sp: number) => {
      const st = makeState({ setPoint: sp }) as any;
      for (const [id, label] of [["g2", "Bad "], ["g3", "Büro "]]) st.groups[id] = { ...st.groups.g1, id, label };
      return st as SystemState;
    };
    let state = multi(21);
    let t = new Date("2026-12-21T16:00:00Z").getTime();
    const { s, calls } = setup(() => state, () => new Date(t));
    for (const r of ["Wohnzimmer", "Bad", "Büro"]) s.setRoom(r, living);
    s.setEnabled(true);
    t += 15 * 60_000;
    await s.tick();
    state = multi(20);
    const st = await s.tick();
    expect(st.every((x) => /gesetzt/.test(x.status))).toBe(true);
    expect(calls.filter(([, v]) => v === 21).length).toBe(3);
  });

  it("wertet Profilsprung nach Rückkehr in Automatik nicht als Handänderung", async () => {
    let t = new Date("2026-12-21T16:00:00Z").getTime();
    let state = makeState({ mode: "MANUAL", setPoint: 21 });
    const { s, calls } = setup(() => state, () => new Date(t));
    s.setRoom("Wohnzimmer", { base: 17, periods: [] });
    s.setEnabled(true);
    t += 60 * 60_000;
    await s.tick(); // pausiert (manuell)
    state = makeState({ setPoint: 17 }); // zurück in Automatik, steht zufällig richtig
    t += 60_000;
    await s.tick();
    state = makeState({ setPoint: 21 }); // HCU springt auf ihr Profil
    t += 60_000;
    await s.tick();
    expect(calls).toEqual([["g1", 17]]);
  });

  it("pausiert bei Manuell, Boost und Abwesenheit", async () => {
    let state = makeState({ mode: "MANUAL" });
    const { s, calls } = setup(() => state, monday17);
    s.setRoom("Wohnzimmer", living);
    s.setEnabled(true);
    expect((await s.tick())[0].status).toMatch(/Manuell/);
    state = makeState({ boost: true });
    expect((await s.tick())[0].status).toMatch(/Boost/);
    state = makeState({ absence: "VACATION" });
    expect((await s.tick())[0].status).toMatch(/Urlaub/);
    expect(calls).toEqual([]);
  });

  it("speichert den Plan dauerhaft", () => {
    const { s, store } = setup(() => makeState(), monday17);
    s.setRoom("Wohnzimmer ", living);
    s.setEnabled(true, 120);
    const reloaded = new JsonStore<ScheduleData>((store as any).file, DEFAULT_SCHEDULE).get();
    expect(reloaded.enabled).toBe(true);
    expect(reloaded.leadMinutes).toBe(120);
    expect(Object.keys(reloaded.rooms)).toEqual(["Wohnzimmer"]);
    expect(s.removeRoom("Wohnzimmer")).toBe(true);
  });
});
