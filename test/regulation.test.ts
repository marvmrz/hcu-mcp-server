import { describe, expect, it } from "vitest";
import { analyzeRegulation, estimateCooling, stopEarlyFromCooling } from "../src/regulation.js";
import type { Sample } from "../src/ai-manager.js";

const now = new Date("2026-12-19T12:00:00Z").getTime();
const series = (n: number, f: (i: number) => Partial<Sample>): Sample[] =>
  Array.from({ length: n }, (_, i) => ({ t: now - (n - i) * 900_000, room: "Schlafzimmer", actual: 20, setPoint: 20, valve: 0, ...f(i) }));

describe("Regelgüte", () => {
  it("zu wenig Daten", () => {
    expect(analyzeRegulation(series(8, () => ({})), "Schlafzimmer ", 48, now).rating).toBe("zu_wenig_daten");
  });
  it("gut, wenn nah am Soll", () => {
    const r = analyzeRegulation(series(96, (i) => ({ actual: 20 + (i % 2 ? 0.3 : -0.2), valve: i % 8 < 3 ? 40 : 0 })), "Schlafzimmer", 48, now);
    expect(r.rating).toBe("gut");
    expect(r.withinPct).toBe(100);
  });
  it("zu warm bei geschlossenem Ventil: Wärme kommt von woanders", () => {
    const r = analyzeRegulation(series(96, () => ({ actual: 21.6, setPoint: 16, valve: 0 })), "Schlafzimmer", 48, now);
    expect(r.rating).toBe("zu_warm");
    expect(r.findings[0]).toMatch(/nicht geheizt/);
  });
  it("zu kalt trotz voller Heizung", () => {
    const r = analyzeRegulation(series(96, () => ({ actual: 18, setPoint: 21, valve: 100 })), "Schlafzimmer", 48, now);
    expect(r.rating).toBe("zu_kalt");
    expect(r.findings[0]).toMatch(/Heizleistung reicht nicht/);
  });
  it("erkennt Überschwingen nach dem Heizen", () => {
    const r = analyzeRegulation(
      series(96, (i) => (i < 30 ? { actual: 19.8, valve: 100 } : { actual: i < 50 ? 21.8 : 20.2, valve: 0 })),
      "Schlafzimmer",
      48,
      now,
    );
    expect(r.maxOvershoot).toBe(1.8);
    expect(r.rating).toBe("schwankt");
  });

  it("verpasstes höheres Zeitfenster ist nicht zu kalt, sondern Ziel nicht erreicht", () => {
    // Grund 21, 2 Std. Fenster 23 (06–08 Berlin = 05–07 UTC), Raum erreicht nur 21,8
    const r = analyzeRegulation(
      series(96, (i) => {
        const h = new Date(now - (96 - i) * 900_000).getUTCHours();
        const win = h >= 5 && h < 7;
        return { room: "Bad", setPoint: win ? 23 : 21, actual: win ? 21.5 + (h - 5) * 0.3 : 21.1, valve: win ? 30 : 10 };
      }),
      "Bad",
      48,
      now,
    );
    expect(r.rating).toBe("ziel_verfehlt");
    expect(r.hoursTooCold).toBe(0);
    expect(r.findings[0]).toMatch(/Die 23 °C ab 06:00 Uhr wurden nicht erreicht/);
  });

  it("Bad: Ziel verfehlt, aber lange genug geheizt = Boden warm, passt", () => {
    const r = analyzeRegulation(
      series(96, (i) => {
        const h = new Date(now - (96 - i) * 900_000).getUTCHours();
        const win = h >= 3 && h < 7;
        return { room: "Bad", setPoint: win ? 23 : 21, actual: win ? 21.8 : 21.1, valve: win ? 100 : 10 };
      }),
      "Bad",
      48,
      now,
    );
    expect(r.rating).toBe("gut");
    expect(r.floorWarm).toHaveLength(1);
    expect(r.findings.join(" ")).toMatch(/Boden war warm/);
  });

  it("bekannte Wärme von außen ist kein Fehler", () => {
    const r = analyzeRegulation(series(96, () => ({ actual: 21.6, setPoint: 16, valve: 0 })), "Schlafzimmer", 48, now, ["Schlafzimmer"]);
    expect(r.rating).toBe("gut");
    expect(r.findings[0]).toMatch(/Bekannt/);
  });

  it("schätzt das Auskühlen ohne Heizen", () => {
    // 12 Std. ohne Heizen, 0,6 °C Abnahme
    const c = estimateCooling(series(48, (i) => ({ actual: 21 - i * 0.0125, setPoint: 17, valve: 0 })), "Schlafzimmer", 7, now);
    expect(c.ratePerHour).toBeCloseTo(0.05, 2);
    expect(stopEarlyFromCooling(c.ratePerHour)).toBe(120);
    expect(stopEarlyFromCooling(0.5)).toBe(60);
    expect(stopEarlyFromCooling(null)).toBe(0);
    expect(estimateCooling(series(8, () => ({ valve: 0, setPoint: 17 })), "Schlafzimmer", 7, now).ratePerHour).toBeNull();
  });
});
