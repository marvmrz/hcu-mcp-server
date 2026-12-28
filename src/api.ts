/**
 * JSON-Schnittstelle für die iOS-App unter /api/v1. Gleicher Bearer-Token wie /mcp.
 * Fehler kommen als { error: "Text für Menschen" }, Zeiten als ISO 8601.
 */
import { analyzeRegulation, type Rating } from "./regulation.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { HcuClient } from "./hcu/client.js";
import { HeatingService, absenceOverride, findRoom, heatingRooms, homeClimate, type HeatingRoom } from "./heating.js";
import { roomKey, type Scheduler } from "./schedule.js";
import { deviceOffset, offsetAdvice, outdoorTemperature, shortTitle, type AiManager, type Sample } from "./ai-manager.js";
import type { Presence, PresenceState } from "./presence.js";
import type { Updater } from "./update/updater.js";
import { listDisplays, type DisplayScheduler } from "./displays.js";

export interface ApiDeps {
  hcu: HcuClient;
  scheduler: Scheduler;
  ai: AiManager;
  presence: Presence;
  updater?: Updater;
  displays?: DisplayScheduler;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** "2026_12_24 18:00" (HCU) -> ISO */
function hcuTimeToIso(t: string | null): string | null {
  if (!t) return null;
  const m = t.match(/^(\d{4})_(\d{2})_(\d{2}) (\d{2}):(\d{2})/);
  if (!m) return null;
  return new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00`).toISOString();
}

export function createApi(deps: ApiDeps) {
  const heating = new HeatingService(deps.hcu);

  const ready = async () => {
    try {
      await deps.hcu.waitUntilReady(10000);
    } catch {
      throw new ApiError(503, "Keine Verbindung zur HCU. Bitte gleich nochmal versuchen.");
    }
  };

  const roomById = (id: string): HeatingRoom => {
    const r = heatingRooms(deps.hcu.state).find((x) => x.id === id) ?? null;
    if (!r) throw new ApiError(404, "Diesen Raum gibt es nicht (mehr).");
    return r;
  };

  const roomJson = (r: HeatingRoom) => {
    const manualUntil = deps.scheduler.overrideUntil(r.name);
    return {
      id: r.id,
      name: roomKey(r.name),
      actual: r.actualTemperature,
      target: r.setPointTemperature,
      humidity: r.humidity,
      co2: r.co2,
      valve: r.valvePosition,
      mode: r.controlMode === "MANUAL" || manualUntil ? "manual" : "auto",
      manualUntil,
      heating: (r.valvePosition ?? 0) > 0 || r.heatingOn === true,
    };
  };

  const VERDICT: Record<Rating, string | null> = { gut: "ok", zu_warm: "zu warm", zu_kalt: "zu kalt", schwankt: "schwingt", ziel_verfehlt: "Ziel nicht erreicht", zu_wenig_daten: null };
  const regulationJson = (samples: Sample[], name: string, hours: number) => {
    const rep = analyzeRegulation(samples, name, hours, Date.now(), deps.ai.data.knownWarmRooms);
    return { verdict: VERDICT[rep.rating], findings: rep.findings, report: rep };
  };
  const roomHistory = (samples: Sample[], name: string, hours: number) => {
    const key = roomKey(name).toLowerCase();
    const from = Date.now() - hours * 3_600_000;
    const ss = samples.filter((s) => s.t >= from && s.room.toLowerCase() === key).sort((a, b) => a.t - b.t);
    // höchstens ~300 Punkte: zu Gruppen zusammenfassen
    const group = Math.max(1, Math.ceil(ss.length / 300));
    const avg = (xs: Array<number | null | undefined>) => {
      const v = xs.filter((x): x is number => typeof x === "number");
      return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
    };
    const r1 = (x: number | null, f = 10) => (x === null ? null : Math.round(x * f) / f);
    const points = [];
    for (let i = 0; i < ss.length; i += group) {
      const g = ss.slice(i, i + group);
      const valve = avg(g.map((s) => s.valve));
      points.push({
        t: new Date(g[0].t).toISOString(),
        actual: r1(avg(g.map((s) => s.actual))),
        target: r1(avg(g.map((s) => s.setPoint))),
        valve: valve === null ? null : r1(valve / 100, 100),
        humidity: r1(avg(g.map((s) => s.humidity)), 1),
      });
    }
    const withBoth = ss.filter((s) => s.actual !== null && s.setPoint !== null);
    const diffs = withBoth.map((s) => s.actual! - s.setPoint!);
    const valves = ss.filter((s) => s.valve !== null);
    const reg = regulationJson(samples, name, hours);
    return {
      room: roomKey(name),
      hours,
      points,
      stats: {
        inBand: diffs.length ? r1(diffs.filter((d) => Math.abs(d) <= 0.5).length / diffs.length, 100) : null,
        maxOver: diffs.length ? r1(Math.max(0, ...diffs)) : null,
        maxUnder: diffs.length ? r1(Math.max(0, ...diffs.map((d) => -d))) : null,
        valveOnShare: valves.length ? r1(valves.filter((s) => s.valve! > 5).length / valves.length, 100) : null,
      },
      verdict: reg.verdict,
      findings: reg.findings,
    };
  };

  const aiSummary = () => {
    const d = deps.ai.data;
    const last = d.log.filter((e) => !e.trigger.startsWith("Chat")).at(-1);
    return {
      enabled: d.enabled,
      lastRun: last?.at ?? null,
      nextRun: d.enabled && deps.ai.hasKey ? new Date((d.lastRunAt || Date.now()) + d.intervalMinutes * 60_000).toISOString() : null,
      summary: last ? (last.error ? `Fehler: ${last.error}` : last.summary) : null,
    };
  };

  const body = (b: unknown): Record<string, any> => (b && typeof b === "object" ? (b as Record<string, any>) : {});

  async function route(method: string, path: string, rawBody: unknown, device: string, query = new URLSearchParams()): Promise<unknown> {
    const b = body(rawBody);
    const parts = path.replace(/^\/api\/v1\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);

    if (method === "GET" && parts[0] === "home" && parts.length === 1) {
      await ready();
      const c = homeClimate(deps.hcu.state);
      const eco = c.absenceType === "PERMANENT" || c.absenceType === "PERIOD";
      return {
        rooms: heatingRooms(deps.hcu.state).filter((r) => !r.standalone).map(roomJson),
        eco: { active: eco, temperature: c.ecoTemperature, until: eco ? hcuTimeToIso(c.absenceEndTime) : null },
        vacation: { active: c.absenceType === "VACATION", until: c.absenceType === "VACATION" ? hcuTimeToIso(c.absenceEndTime) : null, temperature: null },
        ai: aiSummary(),
        presence: {
          people: Object.entries(deps.presence.data.people).map(([dev, p]) => ({ device: dev, name: dev, state: p.state, since: p.since, lastReport: p.lastReport ?? null, me: dev === device })),
          setback: deps.presence.setback(),
        },
        me: { device },
      };
    }

    if (parts[0] === "rooms" && parts[1]) {
      await ready();
      const room = roomById(parts[1]);
      if (method === "GET" && parts.length === 2)
        return { ...roomJson(room), today: deps.scheduler.today(room.name), override: absenceOverride(deps.hcu.state) };
      if (method === "GET" && parts[2] === "history") {
        const hours = Math.min(168, Math.max(1, Number(query.get("hours")) || 24));
        return roomHistory(deps.ai.samples, room.name, hours);
      }
      if (method === "POST" && parts[2] === "target") {
        const t = Number(b.temperature);
        if (!Number.isFinite(t)) throw new ApiError(400, "Bitte eine Temperatur angeben.");
        if (room.controlMode !== "AUTOMATIC") await heating.setControlMode(room.id, "AUTOMATIC");
        await heating.setTemperature(room.id, t);
        await deps.scheduler.tick();
        return { ...roomJson(roomById(room.id)), target: t };
      }
      if (method === "POST" && parts[2] === "auto") {
        if (room.controlMode !== "AUTOMATIC") await heating.setControlMode(room.id, "AUTOMATIC");
        deps.scheduler.resume(room.id);
        await deps.scheduler.tick();
        return roomJson(roomById(room.id));
      }
    }

    if (method === "POST" && parts[0] === "home" && parts[1] === "eco") {
      await ready();
      if (b.active === true) await heating.activateAbsence({});
      else await heating.deactivateAbsence();
      return { ok: true };
    }

    if (method === "POST" && parts[0] === "home" && parts[1] === "vacation") {
      await ready();
      if (b.active === true) {
        const until = String(b.until ?? "");
        if (!/^\d{4}-\d{2}-\d{2}$/.test(until)) throw new ApiError(400, "Bitte ein Enddatum (JJJJ-MM-TT) angeben.");
        const temp = Number(b.temperature ?? 17);
        await heating.activateVacation(temp, `${until} 12:00`);
      } else {
        await heating.deactivateVacation();
      }
      return { ok: true };
    }

    if (parts[0] === "ai") {
      if (method === "GET" && parts.length === 1) {
        const d = deps.ai.data;
        const log = d.log
          .slice(-50)
          .reverse()
          .flatMap((e): Array<{ time: string; room: string | null; change: string; reason: string }> =>
            e.changes.length
              ? e.changes.map((c) => ({ time: e.at, room: c.room, change: c.what, reason: c.reason }))
              : [{ time: e.at, room: null, change: e.error ? "Fehler" : "keine Änderung", reason: e.error ?? e.summary }],
          );
        return {
          hasKey: deps.ai.hasKey,
          limits: { min: d.minTemperature, max: d.maxTemperature, maxStep: 1 },
          ...aiSummary(),
          log,
          next: (() => {
            const o = absenceOverride(deps.hcu.state);
            if (!o) return deps.scheduler.upcoming(24);
            if (!o.until) return [];
            return [{ time: o.until, room: "Alle Räume", temperature: null, reason: `${o.mode === "vacation" ? "Urlaub" : "Eco-Modus"} endet, Heizplan läuft wieder` }];
          })(),
          notes: (d.notes ?? []).map((n) => ({ id: n.id, at: n.at, title: shortTitle(n.title, n.text), text: n.text })),
          reminders: (d.reminders ?? []).filter((r) => !r.doneAt).map((r) => ({ id: r.id, due: r.due, title: shortTitle(r.title, r.task), task: r.task })),
          reports: d.log
            .filter((e) => e.trigger.startsWith("Erinnerung"))
            .slice(-10)
            .reverse()
            .map((e) => {
              const task = e.trigger.replace(/^Erinnerung: /, "");
              const r = (d.reminders ?? []).find((x) => x.task === task);
              return { at: e.at, title: shortTitle(r?.title, task), task, text: e.error ? `Fehler: ${e.error}` : e.summary };
            }),
          outdoor: outdoorTemperature(deps.hcu.state),
          regulation: heatingRooms(deps.hcu.state)
            .filter((r) => !r.standalone)
            .map((r) => ({ roomId: r.id, room: roomKey(r.name), ...regulationJson(deps.ai.samples, r.name, 48), report: undefined })),
          offsets: heatingRooms(deps.hcu.state)
            .filter((r) => !r.standalone)
            .map((r) => {
              const adv = offsetAdvice(d.references ?? [], r.name);
              return { roomId: r.id, room: roomKey(r.name), current: deviceOffset(deps.hcu.state, r.devices.map((x) => x.id)), measurements: adv.count, difference: adv.count ? adv.mean : null, recommend: adv.recommend };
            }),
        };
      }
      if (method === "POST" && parts[1] === "enabled") {
        deps.ai.update({ enabled: b.enabled === true });
        return aiSummary();
      }
    }

    if (method === "GET" && parts[0] === "widget") {
      await ready();
      const st = deps.hcu.state;
      const w: any = (st?.home as any)?.weather;
      const o = absenceOverride(st);
      const people = Object.values(deps.presence.data.people);
      const last = deps.ai.data.log.filter((e) => !e.trigger.startsWith("Chat") && !e.error).at(-1);
      const short = (t: string) => {
        const plain = t.replace(/[*_#`>]/g, "").replace(/^\s*[-•]\s*/gm, "").replace(/\s+/g, " ").trim();
        const first = plain.split(/(?<=[.!?])\s/)[0] ?? plain;
        return first.length > 90 ? `${first.slice(0, 89).trimEnd()}…` : first;
      };
      return {
        updatedAt: new Date().toISOString(),
        rooms: heatingRooms(st)
          .filter((r) => !r.standalone)
          .map((r) => ({
            id: r.id,
            name: roomKey(r.name),
            actual: r.actualTemperature,
            target: r.setPointTemperature,
            humidity: r.humidity,
            heating: (r.valvePosition ?? 0) > 0 || r.heatingOn === true,
            valve: r.valvePosition === null ? null : Math.round(r.valvePosition) / 100,
          })),
        outdoor: w && typeof w.temperature === "number" ? { temp: Math.round(w.temperature * 10) / 10, condition: w.weatherCondition ?? null, daytime: w.weatherDayTime ?? null } : null,
        mode: {
          vacation: o?.mode === "vacation" ? { until: o.until, temp: o.temp } : null,
          eco: o?.mode === "eco" ? { until: o.until, temp: o.temp } : null,
        },
        presence: { home: people.filter((p) => p.state !== "away").length, total: people.length },
        ai: deps.ai.hasKey ? { enabled: deps.ai.data.enabled, summaryShort: last ? short(last.summary) : null } : null,
      };
    }

    if (method === "GET" && parts[0] === "weather") {
      await ready();
      const home: any = deps.hcu.state?.home ?? {};
      const w = home.weather ?? {};
      const [lat, lon] = [Number(home.location?.latitude), Number(home.location?.longitude)];
      const r2 = (x: number) => Math.round(x * 100) / 100;
      const n = (x: unknown, f = 10) => (typeof x === "number" ? Math.round(x * f) / f : null);
      const city = String(home.location?.city ?? "").split(",").slice(1, 2).join("").trim() || null;
      const from = Date.now() - 48 * 3_600_000;
      return {
        location: Number.isFinite(lat) && Number.isFinite(lon) ? { lat: r2(lat), lon: r2(lon), name: city } : null,
        current: {
          temp: n(w.temperature),
          humidity: n(w.humidity, 1),
          wind: n(w.windSpeed),
          windDir: n(w.windDirection, 1),
          condition: w.weatherCondition ?? null,
          daytime: w.weatherDayTime ?? null,
          minToday: n(w.minTemperature),
          maxToday: n(w.maxTemperature),
          at: new Date().toISOString(),
        },
        history: deps.ai.outdoor.filter((o) => o.t >= from).map((o) => ({ t: new Date(o.t).toISOString(), temp: o.temp })),
      };
    }

    if (method === "GET" && parts[0] === "daily") {
      const days = Math.min(180, Math.max(1, Number(query.get("days")) || 30));
      const daily = deps.ai.daily;
      const dates = Object.keys(daily).sort().slice(-days);
      const clean = (r: Record<string, any>) =>
        Object.fromEntries(Object.entries(r).map(([k, v]) => [k, { min: v.min, max: v.max, avg: v.avg !== undefined ? Math.round(v.avg * 10) / 10 : null, ...(v.heatHours !== undefined ? { heatHours: v.heatHours } : {}) }]));
      return { days: dates.map((date) => ({ date, rooms: clean(daily[date]) })) };
    }

    if (method === "POST" && parts[0] === "chat") {
      await ready();
      const messages = Array.isArray(b.messages) ? b.messages : [];
      const clean = messages
        .filter((m: any) => (m?.role === "user" || m?.role === "assistant") && typeof m?.text === "string")
        .map((m: any) => ({
          role: m.role as "user" | "assistant",
          text: String(m.text).slice(0, 4000),
          reaction: typeof m.reaction === "string" && m.reaction ? String(m.reaction).slice(0, 16) : undefined,
        }));
      return await deps.ai.chat(clean, device);
    }

    if (parts[0] === "presence") {
      if (method === "POST" && parts.length === 1) {
        const state = b.state as PresenceState;
        if (!["home", "away", "approaching"].includes(state)) throw new ApiError(400, "state muss home, away oder approaching sein.");
        deps.presence.report(device, state);
        await deps.scheduler.tick();
        return { ok: true, setback: deps.presence.setback() };
      }
      if (method === "GET" && parts.length === 1) {
        const d = deps.presence.data;
        return {
          people: Object.entries(d.people).map(([dev, p]) => ({ device: dev, state: p.state, since: p.since, lastReport: p.lastReport ?? null, me: dev === device })),
          setback: deps.presence.setback(),
          events: (d.events ?? []).slice(-50).reverse(),
        };
      }
      if (method === "DELETE" && parts[1] === "people" && parts[2]) {
        if (!deps.presence.remove(parts[2])) throw new ApiError(404, "Person nicht gefunden.");
        await deps.scheduler.tick();
        return { ok: true };
      }
      if (parts[1] === "settings" && method === "GET") return deps.presence.data.settings;
      if (parts[1] === "settings" && method === "PUT") {
        const patch: Record<string, number> = {};
        for (const k of ["dropC", "waitMin", "preheatKm"]) if (b[k] !== undefined) patch[k] = Number(b[k]);
        return deps.presence.updateSettings(patch);
      }
    }

    if (parts[0] === "displays" && deps.displays) {
      await ready();
      const all = listDisplays(deps.hcu.state);
      const toJson = () => {
        const sch = deps.displays!.schedule;
        const rooms = heatingRooms(deps.hcu.state);
        return {
          schedule: {
            ...sch,
            rooms: sch.rooms.map((n) => rooms.find((r) => roomKey(r.name).toLowerCase() === n.toLowerCase())?.id ?? n),
          },
          displays: listDisplays(deps.hcu.state).map(({ roomId, room, deviceId, level }) => ({ roomId, room, deviceId, level })),
          supported: all.length > 0,
        };
      };
      if (method === "GET" && parts.length === 1) return toJson();
      if (method === "PUT" && parts[1] === "schedule") {
        const patch: Record<string, unknown> = {};
        for (const k of ["enabled", "offAt", "onWeekday", "onWeekend", "dayLevel"]) if (b[k] !== undefined) patch[k] = b[k];
        if (Array.isArray(b.rooms)) {
          const rooms = heatingRooms(deps.hcu.state);
          patch.rooms = b.rooms.map((x: string) => {
            const r = rooms.find((y) => y.id === x) ?? rooms.find((y) => roomKey(y.name).toLowerCase() === String(x).trim().toLowerCase());
            if (!r) throw new ApiError(400, `Raum ${x} gibt es nicht.`);
            return roomKey(r.name);
          });
        }
        deps.displays.update(patch as any);
        await deps.displays.tick();
        return toJson();
      }
      if (method === "POST" && parts[1]) {
        const d = all.find((x) => x.roomId === parts[1] || x.deviceId === parts[1]);
        if (!d) throw new ApiError(404, "In diesem Raum gibt es kein Display.");
        const level = Number(b.level);
        if (!Number.isFinite(level)) throw new ApiError(400, "Bitte eine Helligkeit zwischen 0 und 1 angeben.");
        await deps.displays.setLevel(d, level);
        return { ok: true, level };
      }
    }

    if (parts[0] === "update" && deps.updater) {
      if (method === "GET") return { ...deps.updater.status };
      if (method === "POST") return { result: await deps.updater.check(b.install !== false) };
    }

    throw new ApiError(404, "Unbekannte Adresse.");
  }

  return {
    async handle(req: IncomingMessage, res: ServerResponse, rawBody: unknown, device: string): Promise<void> {
      const url = new URL(req.url ?? "/", "http://localhost");
      try {
        const out = await route(req.method ?? "GET", url.pathname, rawBody, device, url.searchParams);
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify(out));
      } catch (e) {
        const status = e instanceof ApiError ? e.status : 400;
        const msg = e instanceof Error ? e.message : String(e);
        res.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify({ error: msg }));
      }
    },
  };
}

export type Api = ReturnType<typeof createApi>;

/** Hilfsfunktion für Tests und MCP: findet Raum per Name oder ID. */
export const resolveRoom = findRoom;
