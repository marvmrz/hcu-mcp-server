import { describe, expect, it } from "vitest";
import { analyzeRegulation } from "../src/regulation.js";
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
});
