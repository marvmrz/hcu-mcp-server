import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonStore } from "../src/store.js";
import { DEFAULT_SCHEDULE, Scheduler, type ScheduleData } from "../src/schedule.js";
import { AiManager, DEFAULT_AI, History, describeAiLog, type AiData, type HistoryData } from "../src/ai-manager.js";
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
});
