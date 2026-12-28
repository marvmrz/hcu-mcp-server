import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonStore } from "../src/store.js";
import { DEFAULT_PRESENCE, Presence, type PresenceData } from "../src/presence.js";

describe("Anwesenheit", () => {
  it("since nur bei Wechsel, jede Meldung im Protokoll, entfernen", () => {
    let t = Date.parse("2026-12-28T16:00:00Z");
    const p = new Presence(new JsonStore<PresenceData>(join(mkdtempSync(join(tmpdir(), "pr-")), "p.json"), DEFAULT_PRESENCE), () => t);
    p.report("Marvin", "away");
    t += 60_000;
    p.report("Marvin", "away");
    expect(p.data.people.Marvin.since).toBe("2026-12-28T16:00:00.000Z");
    expect(p.data.people.Marvin.lastReport).toBe("2026-12-28T16:01:00.000Z");
    p.report("Marvin", "home");
    expect(p.data.people.Marvin.since).toBe("2026-12-28T16:01:00.000Z");
    expect(p.data.events!.map((e) => e.changed)).toEqual([true, false, true]);
    expect(p.remove("Marvin")).toBe(true);
    expect(p.data.people).toEqual({});
  });
});
