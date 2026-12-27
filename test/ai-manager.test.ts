import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonStore } from "../src/store.js";
import { DEFAULT_SCHEDULE, Scheduler, type ScheduleData } from "../src/schedule.js";
import { AiManager, DEFAULT_AI, History, describeAiLog, offsetAdvice, type AiData, type HistoryData } from "../src/ai-manager.js";
import type { SystemState } from "../src/hcu/state.js";

const state = {
  home: { functionalHomes: { INDOOR_CLIMATE: { absenceType: "NOT_ABSENT" } } },
  devices: {},
  groups: {
    g1: { id: "g1", type: "HEATING", label: "Bad ", channels: [], actualTemperature: 20.4, setPointTemperature: 21, controlMode: "AUTOMATIC", profiles: {} },
  },
} as unknown as SystemState;

function setup(responses: any[], apiKey = "sk-test") {
  const dir = mkdtempSync(join(tmpdir(), "ki-"));
  const scheduler = new Scheduler({
    store: new JsonStore<ScheduleData>(join(dir, "schedule.json"), DEFAULT_SCHEDULE),
    getState: () => state,
    setTemperature: async () => {},
    log: () => {},
  });
  scheduler.setRoom("Bad", { base: 21, periods: [{ days: "täglich", from: "06:00", to: "08:00", temperature: 23 }] });
  const requests: any[] = [];
  const client = {
    beta: {
      messages: {
        create: async (req: any) => {
          requests.push(structuredClone(req));
          const r = responses.shift();
          if (!r) throw new Error("keine Antwort mehr");
          return r;
        },
      },
    },
  } as any;
  let now = new Date("2026-12-18T05:00:00Z").getTime();
  const history = new History(new JsonStore<HistoryData>(join(dir, "history.json"), { samples: [] }));
  const ai = new AiManager({
    store: new JsonStore<AiData>(join(dir, "ai.json"), DEFAULT_AI),
    history,
    scheduler,
    getState: () => state,
    getApiKey: () => apiKey,
    client,
    now: () => now,
    log: () => {},
  });
  return { ai, scheduler, requests, history, advance: (ms: number) => (now += ms) };
}

const toolUse = (name: string, input: unknown) => ({
  stop_reason: "tool_use",
  content: [{ type: "tool_use", id: `tu_${name}`, name, input }],
});
const done = (text: string) => ({ stop_reason: "end_turn", content: [{ type: "text", text }] });

describe("KI-Manager", () => {
  it("ändert den Vorlauf mit Begründung und protokolliert", async () => {
    const { ai, scheduler, requests } = setup([
      toolUse("get_history", { room: "Bad", hours: 24 }),
      toolUse("set_room_lead", { room: "bad", leadMinutes: 120, reason: "Um 06:00 erst 20,4 °C statt 23 °C" }),
      done("Bad heizt jetzt 2 Stunden vorher auf."),
    ]);
    const e = await ai.run("Test");
    expect(e.error).toBeUndefined();
    expect(scheduler.data.rooms["Bad"].leadMinutes).toBe(120);
    expect(e.changes[0].what).toBe("Vorlauf 90 → 120 Min.");
    expect(e.summary).toMatch(/2 Stunden/);
    expect(requests[0].model).toBe("claude-opus-5-5");
    expect(requests[0].fallbacks).toBe("default");
    expect(requests[0].messages[0].content).toMatch(/Bad: ist 20.4 °C/);
    expect(requests[0].messages[0].content).toMatch(/Schlafzimmer so kalt wie möglich/);
    expect(describeAiLog(ai.data)).toMatch(/Vorlauf 90 → 120 Min\. – Um 06:00/);
  });

  it("lehnt Temperaturen außerhalb des Bereichs und fehlende Begründung ab", async () => {
    const { ai, scheduler, requests } = setup([
      toolUse("set_room_schedule", { room: "Bad", base: 26, periods: [], reason: "wärmer" }),
      toolUse("set_room_lead", { room: "Bad", leadMinutes: 60 }),
      done("Nichts geändert."),
    ]);
    const e = await ai.run("Test");
    expect(e.changes).toEqual([]);
    expect(scheduler.data.rooms["Bad"].base).toBe(21);
    const results = requests[1].messages.at(-1).content[0];
    expect(results.is_error).toBe(true);
    expect(results.content).toMatch(/außerhalb des erlaubten Bereichs 16 bis 23/);
    expect(requests[2].messages.at(-1).content[0].content).toMatch(/Begründung fehlt/);
  });

  it("läuft ohne Schlüssel nicht und meldet das", async () => {
    const { ai } = setup([], "");
    const e = await ai.run("Test");
    expect(e.error).toMatch(/Kein Claude-API-Schlüssel/);
  });

  it("sammelt Verlauf und startet erst, wenn eingeschaltet und fällig", async () => {
    const { ai, history, requests, advance } = setup([done("Alles gut."), done("Weiter gut.")]);
    await ai.tick();
    expect(requests.length).toBe(0); // aus
    ai.update({ enabled: true });
    await ai.tick();
    expect(requests.length).toBe(1);
    advance(60 * 60_000);
    await ai.tick();
    expect(requests.length).toBe(1); // erst nach 180 min wieder
    advance(121 * 60_000);
    await ai.tick();
    expect(requests.length).toBe(2);
    expect(history.hourly("Bad", 24, "Europe/Berlin", Date.now() + 86_400_000 * 400)).toMatch(/Keine Messwerte/);
    expect(history.hourly("Bad", 24, "Europe/Berlin", new Date("2026-12-18T09:00:00Z").getTime())).toMatch(/20.4 \| 21/);
  });

  it("prüft Einstellungen", () => {
    const { ai } = setup([]);
    expect(() => ai.update({ intervalMinutes: 5 })).toThrow(/Abstand/);
    expect(() => ai.update({ minTemperature: 24 })).toThrow(/Temperaturbereich/);
  });

  it("Chat: setzt Emoji-Reaktion und gibt Nutzer-Reaktionen weiter", async () => {
    const { ai, requests } = setup([toolUse("react", { emoji: "👍" }), done("Gern!")]);
    const r = await ai.chat(
      [
        { role: "user", text: "Mach Bad wärmer" },
        { role: "assistant", text: "Erledigt.", reaction: "❤️" },
        { role: "user", text: "Danke" },
      ],
      "iPhone",
    );
    expect(r.reply).toBe("Gern!");
    expect(r.reaction).toBe("👍");
    expect(requests[0].messages[1].content).toMatch(/\[Reaktion des Nutzers: ❤️\]/);
    const r2 = await (setup([done("Hallo")]).ai.chat([{ role: "user", text: "Hi" }], "iPhone"));
    expect(r2.reaction).toBeNull();
  });

  it("Chat: speichert Vergleichsmessungen und empfiehlt Offset", async () => {
    const { ai, advance } = setup([
      toolUse("record_reference", { room: "Bad", temperature: 19.4 }),
      done("Notiert."),
      toolUse("record_reference", { room: "bad", temperature: 19.5 }),
      done("Empfehlung -1."),
    ]);
    await ai.chat([{ role: "user", text: "Thermometer zeigt 19,4" }], "iPhone");
    advance(6 * 3600_000);
    await ai.chat([{ role: "user", text: "jetzt 19,5" }], "iPhone");
    expect(ai.data.references).toHaveLength(2);
    expect(offsetAdvice(ai.data.references!, "Bad ", new Date("2026-12-18T12:00:00Z").getTime()).recommend).toBe(-1);
  });

  it("Offset-Empfehlung erst ab zwei passenden Messungen und 0,5 °C", () => {
    const at = new Date().toISOString();
    const m = (t: number, r: number) => ({ at, room: "Bad", thermostat: t, reference: r });
    expect(offsetAdvice([m(20, 21)], "Bad").recommend).toBeNull();
    expect(offsetAdvice([m(20, 21), m(21, 22.2)], "Bad").recommend).toBe(1);
    expect(offsetAdvice([m(20, 20.2), m(21, 21.3)], "Bad").recommend).toBeNull();
    expect(offsetAdvice([m(20, 22), m(21, 20)], "Bad").recommend).toBeNull();
  });
});

describe("Gedächtnis", () => {
  it("parst Ortszeit", async () => {
    const { parseLocalTime } = await import("../src/ai-manager.js");
    expect(new Date(parseLocalTime("2026-12-24 18:00")).toISOString()).toBe("2026-12-24T17:00:00.000Z");
    expect(new Date(parseLocalTime("2026-07-01T12:00")).toISOString()).toBe("2026-07-01T10:00:00.000Z");
  });

  it("speichert Notiz und Erinnerung, meldet sich zur Zeit von selbst", async () => {
    const { ai, requests, advance } = setup([
      toolUse("save_note", { text: "Urlaub bis 28.12., Abkühlung beobachten" }),
      toolUse("set_reminder", { time: "2026-12-18 12:00", task: "Abkühlung zusammenfassen" }),
      done("Mach ich."),
      done("Die Räume sind um 1 °C abgekühlt."),
    ]);
    await ai.chat([{ role: "user", text: "Merk dir das" }], "iPhone");
    expect(ai.data.notes?.[0].text).toMatch(/Urlaub/);
    expect(ai.data.reminders?.[0].due).toBe("2026-12-18T11:00:00.000Z");
    await ai.tick(); // 06:00 Berlin: noch nicht fällig, Manager aus -> nichts
    expect(requests.length).toBe(3);
    advance(6 * 3600_000);
    await ai.tick();
    expect(requests.length).toBe(4);
    expect(requests[3].messages[0].content).toMatch(/Erinnerung ist fällig.*Abkühlung zusammenfassen/s);
    expect(requests[3].messages[0].content).toMatch(/Urlaub bis 28\.12\./);
    expect(ai.data.reminders?.[0].doneAt).toBeTruthy();
    expect(ai.data.log.at(-1)!.summary).toMatch(/abgekühlt/);
  });

  it("sammelt Tageswerte mit Außentemperatur", () => {
    const dir = mkdtempSync(join(tmpdir(), "day-"));
    const h = new History(new JsonStore<HistoryData>(join(dir, "h.json"), { samples: [] }));
    const st = { ...state, home: { ...(state as any).home, weather: { temperature: 4.76 } } } as any;
    h.record(st, new Date("2026-12-18T10:00:00Z").getTime());
    h.record({ ...st, groups: { g1: { ...(st.groups.g1), actualTemperature: 19.9 } } }, new Date("2026-12-18T11:00:00Z").getTime());
    expect(h.daily["2026-12-18"]["Bad"]).toMatchObject({ min: 19.9, max: 20.4 });
    expect(h.daily["2026-12-18"]["Außen"]).toMatchObject({ min: 4.8, max: 4.8, avg: 4.8 });
    expect(h.daily["2026-12-18"]["Bad"].avg).toBeCloseTo(20.15);
    expect(h.outdoor).toHaveLength(2);
    expect(h.dailyTable("Bad", 7)).toMatch(/2026-12-18 \| Bad \| 19.9 \| 20.2 \| 20.4/);
  });

  it("rechnet zurückliegende Tage aus den 15-Minuten-Werten nach", () => {
    const dir = mkdtempSync(join(tmpdir(), "day-"));
    const old = [0, 1, 2, 3].map((i) => ({ t: new Date("2026-12-17T12:00:00Z").getTime() + i * 900_000, room: "Bad", actual: 20 + i, setPoint: 21, valve: 100 }));
    const h = new History(new JsonStore<HistoryData>(join(dir, "h.json"), { samples: old }));
    h.record(state, new Date("2026-12-18T10:00:00Z").getTime());
    expect(h.daily["2026-12-17"]["Bad"]).toMatchObject({ min: 20, max: 23, avg: 21.5, heatHours: 1 });
    expect(h.daily["2026-12-18"]["Bad"]).toMatchObject({ min: 20.4, max: 20.4 });
  });

  it("lange Notizen: bis 2000 Zeichen ganz, darüber Fehlermeldung statt Abschneiden", async () => {
    const { ai, requests } = setup([
      toolUse("save_note", { text: "x".repeat(1500) }),
      toolUse("save_note", { text: "y".repeat(2500) }),
      toolUse("update_note", { id: 1, text: "kurz" }),
      done("ok"),
    ]);
    await ai.chat([{ role: "user", text: "merk" }], "iPhone");
    expect(ai.data.notes).toHaveLength(1);
    expect(ai.data.notes![0].text).toBe("kurz");
    expect(JSON.stringify(requests[2].messages.at(-1))).toMatch(/Notiz zu lang \(2500 Zeichen/);
  });
});
