/**
 * Regelgüte: Wie gut halten die Thermostate ihr Soll? Ausgewertet aus dem
 * 15-Minuten-Verlauf (ist, soll, Ventil/Heizanforderung in %).
 */
import type { Sample } from "./ai-manager.js";
import { roomKey } from "./schedule.js";

export type Rating = "gut" | "zu_warm" | "zu_kalt" | "schwankt" | "zu_wenig_daten";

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
  /** Klartext für Menschen */
  findings: string[];
}

const STEP_H = 0.25;

export function analyzeRegulation(samples: Sample[], room: string, hours = 48, now = Date.now()): RegulationReport {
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
    findings: [],
  };
  if (ss.length < 16) {
    r.findings.push(`Erst ${r.hours} Stunden Messwerte, für eine Bewertung braucht es mindestens 4 Stunden, besser 1–2 Tage.`);
    return r;
  }
  let within = 0;
  const valves: number[] = [];
  let heating: boolean | null = null;
  let lastHeatEnd = -1;
  let overshoot = 0;
  for (let i = 0; i < ss.length; i++) {
    const s = ss[i];
    const d = s.actual! - s.setPoint!;
    if (Math.abs(d) <= 0.5) within++;
    const v = s.valve;
    if (v !== null) valves.push(v);
    if (d > 1) {
      r.hoursTooWarm += STEP_H;
      if (v !== null && v <= 5) r.hoursTooWarmValveClosed += STEP_H;
    }
    if (d < -1) {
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
  r.withinPct = Math.round((within / ss.length) * 100);
  r.valveAvg = valves.length ? Math.round(valves.reduce((a, b) => a + b, 0) / valves.length) : null;
  r.maxOvershoot = lastHeatEnd >= 0 ? round1(overshoot) : null;
  for (const k of ["hoursTooWarm", "hoursTooWarmValveClosed", "hoursTooCold", "hoursTooColdValveOpen"] as const) r[k] = round1(r[k]);

  const share = (h: number) => h / r.hours;
  if (share(r.hoursTooWarmValveClosed) >= 0.25) {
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
  const perDay = (r.switches / r.hours) * 24;
  if (perDay > 24) r.findings.push(`Heizt sehr oft an und aus (${Math.round(perDay)}× pro Tag). Für Fußbodenheizung ungewöhnlich, Regelungsart in der Homematic-App prüfen.`);

  if (share(r.hoursTooWarm) >= 0.25) r.rating = "zu_warm";
  else if (share(r.hoursTooCold) >= 0.25) r.rating = "zu_kalt";
  else if ((r.maxOvershoot ?? 0) >= 1.5 || perDay > 24 || r.withinPct < 50) r.rating = "schwankt";
  else r.rating = "gut";
  if (r.rating === "gut") r.findings.push(`Regelt gut: ${r.withinPct} % der Zeit höchstens 0,5 °C neben dem Soll.`);
  else if (!r.findings.length) r.findings.push(`Nur ${r.withinPct} % der Zeit nah am Soll (±0,5 °C).`);
  return r;
}

export function describeRegulation(reports: RegulationReport[]): string {
  const label: Record<Rating, string> = { gut: "gut", zu_warm: "zu warm", zu_kalt: "zu kalt", schwankt: "schwankt", zu_wenig_daten: "zu wenig Daten" };
  return reports.map((r) => `- ${r.room} (${r.hours} Std.): ${label[r.rating]}. ${r.findings.join(" ")}`).join("\n");
}
