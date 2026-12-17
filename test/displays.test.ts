import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonStore } from "../src/store.js";
import { DEFAULT_DISPLAYS, DisplayScheduler, isOff, listDisplays, type DisplayData } from "../src/displays.js";

const at = (day: number, hh: number, mm = 0) => day * 1440 + hh * 60 + mm;
const s = DEFAULT_DISPLAYS.schedule;

function state(level = 0.75) {
  return {
    home: {},
    devices: {
      D1: { id: "D1", label: "WGTC", functionalChannels: { "2": { functionalChannelType: "BACKLIGHT_CHANNEL", on: true, dimLevel: level } } },
      D2: { id: "D2", label: "WGTC", functionalChannels: { "2": { functionalChannelType: "BACKLIGHT_CHANNEL", on: true, dimLevel: 0.75 } } },
    },
    groups: {
      m1: { id: "m1", type: "META", label: "Schlafzimmer", channels: [{ deviceId: "D1", channelIndex: 2 }] },
      m2: { id: "m2", type: "META", label: "Bad ", channels: [{ deviceId: "D2", channelIndex: 2 }] },
      h1: { id: "h1", type: "HEATING", label: "Schlafzimmer", channels: [], profiles: {} },
    },
  } as any;
}

describe("Display-Zeitplan", () => {
  it("aus ab 22 Uhr, werktags an um 8, am Wochenende um 10", () => {
    expect(isOff(s, at(0, 21, 59))).toBe(false);
    expect(isOff(s, at(0, 22))).toBe(true);
    expect(isOff(s, at(1, 7, 59))).toBe(true);
    expect(isOff(s, at(1, 8))).toBe(false);
    expect(isOff(s, at(5, 9))).toBe(true); // Samstag 9 Uhr
    expect(isOff(s, at(5, 10))).toBe(false);
    expect(isOff(s, at(0, 9))).toBe(false); // Montag 9 Uhr
  });

  it("findet Displays mit Raum", () => {
    const d = listDisplays(state());
    expect(d.map((x) => [x.room, x.roomId, x.level])).toEqual([
      ["Bad", null, 0.75],
      ["Schlafzimmer", "h1", 0.75],
    ]);
  });

  it("schaltet nur die gewählten Räume und nur beim Wechsel", async () => {
    let st = state();
    const calls: any[] = [];
    let now = new Date("2026-12-21T21:30:00Z").getTime(); // Mo 22:30 Berlin
    const ds = new DisplayScheduler({
      store: new JsonStore<DisplayData>(join(mkdtempSync(join(tmpdir(), "disp-")), "d.json"), DEFAULT_DISPLAYS),
      hcu: {
        isReady: true,
        get state() {
          return st;
        },
        systemRequest: async (path: string, body: any) => {
          calls.push(body);
          return null;
        },
      } as any,
      now: () => now,
      log: () => {},
    });
    await ds.tick();
    expect(calls).toEqual([{ deviceId: "D1", channelIndex: 2, dimLevel: 0 }]);
    st = state(0.4); // jemand dreht von Hand hoch
    await ds.tick();
    expect(calls.length).toBe(1);
    now = new Date("2026-12-22T07:00:00Z").getTime(); // Di 08:00
    await ds.tick();
    expect(calls.at(-1)).toEqual({ deviceId: "D1", channelIndex: 2, dimLevel: 0.75 });
    expect(() => ds.update({ offAt: "25:00" })).toThrow(/Uhrzeit/);
  });
});
