/**
 * Regelgüte: Wie gut halten die Thermostate ihr Soll? Ausgewertet aus dem
 * 15-Minuten-Verlauf (ist, soll, Ventil/Heizanforderung in %).
 */
import type { Sample } from "./ai-manager.js";
import { roomKey } from "./schedule.js";

export type Rating = "gut" | "zu_warm" | "zu_kalt" | "schwankt" | "ziel_verfehlt" | "zu_wenig_daten";

export interface RegulationReport {
  room: string;
  hours: number;
  rating: Rating;
  /** Anteil der Zeit innerhalb ±0,5 °C vom Soll (%) */
  withinPct: number | null;
  /** Stunden mehr als 1 °C über Soll */
  hoursTooWarm: number;
  /** davon mit (fast) geschlossenem Ventil */
  hoursTooWarmValveClosed: number;
  /** Stunden mehr als 1 °C unter Soll */
  hoursTooCold: number;
  /** davon mit (fast) voller Heizleistung */
  hoursTooColdValveOpen: number;
  /** größte Überschreitung nach einer Heizphase (°C) */
  maxOvershoot: number | null;
  /** mittlere Heizanforderung (%) */
  valveAvg: number | null;
  /** Wechsel zwischen Heizen und Nicht-Heizen */
  switches: number;
  /** Höhere Zeitfenster, deren Soll nie erreicht wurde */
  missedTargets: Array<{ from: string; target: number; maxActual: number; maxAt: string }>;
  /** Bad/Dusche: Fenster, in denen der Raum das Soll nicht erreichte, der Boden aber genug geheizt wurde */
  floorWarm: Array<{ from: string; heatHours: number }>;
  /** Klartext für Menschen */
  findings: string[];
}

const STEP_H = 0.25;
/** So lange nach einem Sollwertsprung zählt eine Abweichung in Sprungrichtung nicht (Fußbodenheizung ist träge). */
const TRANSITION_MS = 4 * 3_600_000;
/** Räume, in denen im höheren Zeitfenster ein warmer Boden zählt, nicht die Raumtemperatur */
const FLOOR_COMFORT = /bad|dusche/i;
/** So viele Stunden volle Heizleistung im Fenster (inkl. Vorlauf) gelten als "Boden warm" */
const FLOOR_HOURS = 1.5;

export function analyzeRegulation(samples: Sample[], room: string, hours = 48, now = Date.now(), knownWarmRooms: string[] = []): RegulationReport {
  const knownWarm = knownWarmRooms.some((k) => roomKey(k).toLowerCase() === roomKey(room).toLowerCase());
  const key = roomKey(room).toLowerCase();
  const from = now - hours * 3_600_000;
  const ss = samples.filter((s) => s.t >= from && s.room.toLowerCase() === key && s.actual !== null && s.setPoint !== null).sort((a, b) => a.t - b.t);
  const r: RegulationReport = {
    room: roomKey(room),
    hours: Math.round(ss.length * STEP_H * 10) / 10,
    rating: "zu_wenig_daten",
    withinPct: null,
    hoursTooWarm: 0,
    hoursTooWarmValveClosed: 0,
    hoursTooCold: 0,
    hoursTooColdValveOpen: 0,
    maxOvershoot: null,
    valveAvg: null,
    switches: 0,
    missedTargets: [],
    floorWarm: [],
    findings: [],
  };
  if (ss.length < 16) {
    r.findings.push(`Erst ${r.hours} Stunden Messwerte, für eine Bewertung braucht es mindestens 4 Stunden, besser 1–2 Tage.`);
    return r;
  }
  // Sollwertsprünge: Zeitpunkt und Richtung des letzten Wechsels pro Messpunkt
  const jump: Array<{ at: number; dir: number }> = [];
  let cur = { at: -Infinity, dir: 0 };
  for (let i = 0; i < ss.length; i++) {
    if (i > 0 && Math.abs(ss[i].setPoint! - ss[i - 1].setPoint!) >= 0.5) cur = { at: ss[i].t, dir: Math.sign(ss[i].setPoint! - ss[i - 1].setPoint!) };
    jump.push(cur);
  }
  // Höhere Zeitfenster, die nie erreicht wurden
  const fmt = new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin", hour: "2-digit", minute: "2-digit" });
  for (let i = 1; i < ss.length; i++) {
    if (!(jump[i].dir > 0 && jump[i].at === ss[i].t)) continue;
    let j = i;
    let best = ss[i];
    let heat = 0;
    while (j < ss.length && ss[j].setPoint === ss[i].setPoint) {
      if (ss[j].actual! > best.actual!) best = ss[j];
      heat += ((ss[j].valve ?? 0) / 100) * STEP_H;
      j++;
    }
    if (j >= ss.length && ss.at(-1)!.t - ss[i].t < TRANSITION_MS) continue; // läuft noch
    if (best.actual! < ss[i].setPoint! - 0.5 && FLOOR_COMFORT.test(room) && heat >= FLOOR_HOURS) {
      r.floorWarm.push({ from: fmt.format(new Date(ss[i].t)), heatHours: Math.round(heat * 10) / 10 });
    } else if (best.actual! < ss[i].setPoint! - 0.5) {
      r.missedTargets.push({ from: fmt.format(new Date(ss[i].t)), target: ss[i].setPoint!, maxActual: best.actual!, maxAt: fmt.format(new Date(best.t)) });
    }
  }
  let counted = 0;
  let within = 0;
  const valves: number[] = [];
  let heating: boolean | null = null;
  let lastHeatEnd = -1;
  let overshoot = 0;
  for (let i = 0; i < ss.length; i++) {
    const s = ss[i];
    const d = s.actual! - s.setPoint!;
    // in der Übergangszeit nach einem Sprung zählt Abweichung in Sprungrichtung nicht
    const inTransition = s.t - jump[i].at < TRANSITION_MS && Math.sign(-d) === jump[i].dir && Math.abs(d) > 0.5;
    if (!inTransition) {
      counted++;
      if (Math.abs(d) <= 0.5) within++;
    }
    const v = s.valve;
    if (v !== null) valves.push(v);
    if (d > 1 && !inTransition) {
      r.hoursTooWarm += STEP_H;
      if (v !== null && v <= 5) r.hoursTooWarmValveClosed += STEP_H;
    }
    if (d < -1 && !inTransition) {
      r.hoursTooCold += STEP_H;
      if (v !== null && v >= 90) r.hoursTooColdValveOpen += STEP_H;
    }
    if (v !== null) {
      const on = v > 5;
      if (heating !== null && on !== heating) r.switches++;
      if (heating && !on) lastHeatEnd = i;
      heating = on;
    }
    // Überschwingen: bis 6 Stunden nach Ende einer Heizphase, gleiches Soll
    if (lastHeatEnd >= 0 && (s.t - ss[lastHeatEnd].t) <= 6 * 3_600_000 && s.setPoint === ss[lastHeatEnd].setPoint) {
      overshoot = Math.max(overshoot, d);
    }
  }
  const round1 = (x: number) => Math.round(x * 10) / 10;
  r.withinPct = counted ? Math.round((within / counted) * 100) : null;
  r.valveAvg = valves.length ? Math.round(valves.reduce((a, b) => a + b, 0) / valves.length) : null;
  r.maxOvershoot = lastHeatEnd >= 0 ? round1(overshoot) : null;
  for (const k of ["hoursTooWarm", "hoursTooWarmValveClosed", "hoursTooCold", "hoursTooColdValveOpen"] as const) r[k] = round1(r[k]);

  const share = (h: number) => h / r.hours;
  if (share(r.hoursTooWarmValveClosed) >= 0.25 && knownWarm) {
    r.findings.push(`Wärmer als eingestellt, ohne selbst zu heizen. Bekannt: Die Wärme kommt von außen, die Stellantriebe schließen.`);
  } else if (share(r.hoursTooWarmValveClosed) >= 0.25) {
    r.findings.push(
      `${r.hoursTooWarmValveClosed} Std. über 1 °C zu warm, obwohl das Thermostat nicht geheizt hat. Die Wärme kommt also nicht über diesen Heizkreis: z. B. Stellantrieb schließt nicht richtig, Zuleitungen anderer Räume laufen durch den Boden, Nachbarräume oder Sonne.`,
    );
  } else if (share(r.hoursTooWarm) >= 0.25) {
    r.findings.push(`${r.hoursTooWarm} Std. über 1 °C zu warm, das Thermostat heizt dabei noch zeitweise. Es heizt zu lange nach; Vorlauf kürzen oder Soll senken hilft.`);
  }
  if (share(r.hoursTooColdValveOpen) >= 0.25) {
    r.findings.push(
      `${r.hoursTooColdValveOpen} Std. über 1 °C zu kalt, obwohl voll geheizt wurde. Die Heizleistung reicht nicht: Vorlauftemperatur der Wärmepumpe, Durchfluss am Verteiler oder Vorlaufzeit prüfen.`,
    );
  } else if (share(r.hoursTooCold) >= 0.25) {
    r.findings.push(`${r.hoursTooCold} Std. über 1 °C zu kalt, aber nicht mit voller Leistung geheizt. Meist braucht der Raum mehr Vorlauf vor dem Zeitraum.`);
  }
  if (r.maxOvershoot !== null && r.maxOvershoot >= 1.5) {
    r.findings.push(`Nach dem Heizen schießt die Temperatur bis ${r.maxOvershoot} °C über das Soll hinaus. Bei Fußbodenheizung hilft früher aufhören: Regelung in der Homematic-App auf Fußbodenheizung stellen, Vorlauf kürzen.`);
  }
  for (const m of r.missedTargets) {
    r.findings.push(
      FLOOR_COMFORT.test(room)
        ? `Die ${m.target} °C ab ${m.from} Uhr wurden nicht erreicht (höchstens ${m.maxActual} °C um ${m.maxAt} Uhr) und es wurde zu kurz geheizt, damit der Boden warm wird. Mehr Vorlauf hilft.`
        : `Die ${m.target} °C ab ${m.from} Uhr wurden nicht erreicht (höchstens ${m.maxActual} °C um ${m.maxAt} Uhr). Mehr Vorlauf oder das Zeitfenster kürzer bzw. niedriger planen.`,
    );
  }
  for (const f of r.floorWarm) {
    r.findings.push(`Ab ${f.from} Uhr ${f.heatHours} Std. voll geheizt: Der Boden war warm, auch wenn die Raumluft das Soll nicht ganz erreicht hat. Das passt.`);
  }
  const perDay = (r.switches / r.hours) * 24;
  if (perDay > 24) r.findings.push(`Heizt sehr oft an und aus (${Math.round(perDay)}× pro Tag). Für Fußbodenheizung ungewöhnlich, Regelungsart in der Homematic-App prüfen.`);

  const warmIsKnown = knownWarm && r.hoursTooWarm - r.hoursTooWarmValveClosed < 0.25 * r.hours;
  if (share(r.hoursTooWarm) >= 0.25 && !warmIsKnown) r.rating = "zu_warm";
  else if (share(r.hoursTooCold) >= 0.25) r.rating = "zu_kalt";
  else if ((r.maxOvershoot ?? 0) >= 1.5 || perDay > 24 || (!warmIsKnown && (r.withinPct ?? 100) < 50)) r.rating = "schwankt";
  else if (r.missedTargets.length) r.rating = "ziel_verfehlt";
  else r.rating = "gut";
  if (r.rating === "gut" && !(warmIsKnown && share(r.hoursTooWarm) >= 0.25)) r.findings.push(`Regelt gut: ${r.withinPct} % der Zeit höchstens 0,5 °C neben dem Soll.`);
  else if (!r.findings.length) r.findings.push(`Nur ${r.withinPct} % der Zeit nah am Soll (±0,5 °C).`);
  return r;
}

export function describeRegulation(reports: RegulationReport[]): string {
  const label: Record<Rating, string> = { gut: "gut", zu_warm: "zu warm", zu_kalt: "zu kalt", schwankt: "schwankt", ziel_verfehlt: "Ziel nicht erreicht", zu_wenig_daten: "zu wenig Daten" };
  return reports.map((r) => `- ${r.room} (${r.hours} Std.): ${label[r.rating]}. ${r.findings.join(" ")}`).join("\n");
}

/**
 * Auskühlen ohne Heizen: mittlere Abnahme in °C pro Stunde aus Abschnitten
 * von mindestens 3 Stunden, in denen nicht geheizt wurde und der Raum über dem Soll lag.
 */
export function estimateCooling(samples: Sample[], room: string, days = 7, now = Date.now()): { ratePerHour: number | null; hours: number } {
  const key = roomKey(room).toLowerCase();
  const ss = samples
    .filter((s) => s.t >= now - days * 86_400_000 && s.room.toLowerCase() === key && typeof s.actual === "number" && typeof s.setPoint === "number")
    .sort((a, b) => a.t - b.t);
  const rates: Array<{ rate: number; h: number }> = [];
  let start = -1;
  const close = (end: number) => {
    if (start < 0) return;
    const a = ss[start];
    const b = ss[end];
    const h = (b.t - a.t) / 3_600_000;
    if (h >= 3) rates.push({ rate: (a.actual! - b.actual!) / h, h });
    start = -1;
  };
  for (let i = 0; i < ss.length; i++) {
    const s = ss[i];
    const coasting = (s.valve ?? 0) <= 5 && s.actual! > s.setPoint! + 0.3;
    const gap = i > 0 && s.t - ss[i - 1].t > 40 * 60_000;
    if (!coasting || gap) close(i - 1);
    if (coasting && start < 0) start = i;
  }
  close(ss.length - 1);
  const hours = rates.reduce((x, r) => x + r.h, 0);
  if (hours < 6) return { ratePerHour: null, hours: Math.round(hours) };
  const rate = rates.reduce((x, r) => x + r.rate * r.h, 0) / hours;
  return { ratePerHour: Math.max(0, Math.round(rate * 1000) / 1000), hours: Math.round(hours) };
}

/** Räume, in denen morgens der warme Boden zählt: dort nicht automatisch früher aufhören. */
export function isFloorComfortRoom(room: string): boolean {
  return FLOOR_COMFORT.test(room);
}

/** Minuten früher aufhören: so lange, wie der Raum braucht, um 0,5 °C abzukühlen (15er-Schritte, höchstens 120). */
export function stopEarlyFromCooling(ratePerHour: number | null): number {
  if (ratePerHour === null) return 0;
  if (ratePerHour <= 0.25 / 2) return 120;
  return Math.min(120, Math.round(((0.5 / ratePerHour) * 60) / 15) * 15);
}
