/**
 * MCP-Werkzeuge. Namen auf Englisch (stabil für Clients), Beschreibungen und
 * Antworten auf Deutsch.
 */
import type { Presence } from "../presence.js";
import { analyzeRegulation, describeRegulation } from "../regulation.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { HcuClient } from "../hcu/client.js";
import { HeatingService, findRoom, heatingRooms, homeClimate, type HeatingRoom } from "../heating.js";
import { describeAiLog, type AiManager } from "../ai-manager.js";
import type { Updater } from "../update/updater.js";
import { DAY_KEYS, describeSchedule, roomKey, type RoomSchedule, type Scheduler } from "../schedule.js";

export interface ToolOptions {
  /** Erlaubt hcu_request auch für Alarmanlage, Türschlösser und Garagentore. */
  allowSecurity?: boolean;
  /** Eigener Heizplan des Servers; ohne ihn gibt es keine heating_schedule_*-Werkzeuge. */
  scheduler?: Scheduler;
  /** KI-Manager; ohne ihn gibt es keine ai_manager_*-Werkzeuge. */
  ai?: AiManager;
  updater?: Updater;
  presence?: Presence;
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/** Pfade, die hcu_request immer erlaubt. */
const SAFE_PREFIXES = [
  "/hmip/home/getSystemState",
  "/hmip/device/control/",
  "/hmip/group/switching/",
  "/hmip/group/heating/",
  "/hmip/group/profile/",
  "/hmip/group/linked/control/",
  "/hmip/home/heating/",
  "/hmip/rule/enableSimpleRule",
];
/** Pfade, die nur mit allowSecurity erlaubt sind. */
const SECURITY_PATHS = [
  "/hmip/home/security/",
  "/hmip/device/control/setLockState",
  "/hmip/device/control/setDoorLockActive",
  "/hmip/device/control/setDoorLockActiveWithAuthorization",
  "/hmip/device/control/pullLatch",
  "/hmip/device/control/sendDoorCommand",
  "/hmip/device/control/toggleGarageDoorState",
];

export function isPathAllowed(path: string, allowSecurity: boolean): boolean {
  if (!path.startsWith("/hmip/") || path.includes("..")) return false;
  if (SECURITY_PATHS.some((p) => path.startsWith(p))) return allowSecurity;
  return SAFE_PREFIXES.some((p) => path.startsWith(p));
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const json = (data: unknown) => text(JSON.stringify(data, null, 2));

function fmt(v: number | null, unit: string): string {
  return v === null ? "–" : `${String(v).replace(".", ",")} ${unit}`;
}

const MODE_DE: Record<string, string> = { AUTOMATIC: "Automatik (Zeitprofil)", MANUAL: "Manuell", ECO: "Eco" };
const ABSENCE_DE: Record<string, string> = {
  NOT_ABSENT: "keiner",
  PERIOD: "Eco bis zu einem Zeitpunkt",
  PERMANENT: "Eco dauerhaft",
  VACATION: "Urlaub",
  PARTY: "Party",
};

function actuatorText(r: HeatingRoom): string {
  if (r.valvePosition !== null) return `Ventil ${r.valvePosition} %`;
  if (r.heatingOn !== null) return r.heatingOn ? "Heizung an" : "Heizung aus";
  return "Ventil –";
}

function roomLine(r: HeatingRoom): string {
  const extras = [
    r.boost ? "Boost läuft" : null,
    r.party ? "Party-Modus" : null,
    r.windowState === "OPEN" ? "Fenster offen" : null,
    r.co2 !== null ? `CO₂ ${r.co2} ppm` : null,
    r.standalone ? "ohne Heizungsgruppe, nur lesbar" : null,
  ].filter(Boolean);
  const profile = r.profiles.find((p) => p.active)?.name;
  return (
    `- ${r.name}: ist ${fmt(r.actualTemperature, "°C")}, soll ${fmt(r.setPointTemperature, "°C")}, ` +
    `Luftfeuchte ${fmt(r.humidity, "%")}, ${actuatorText(r)}, ` +
    `Modus ${MODE_DE[r.controlMode ?? ""] ?? r.controlMode ?? "–"}` +
    (profile ? `, Profil ${profile}` : "") +
    (extras.length ? ` (${extras.join(", ")})` : "")
  );
}

async function ready(hcu: HcuClient): Promise<void> {
  await hcu.waitUntilReady(10000);
}

function errorResult(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  return { ...text(`Fehler: ${msg}`), isError: true };
}

export function registerTools(server: McpServer, hcu: HcuClient, opts: ToolOptions = {}): void {
  const heating = new HeatingService(hcu);

  const wrap =
    <A>(fn: (args: A) => Promise<ReturnType<typeof text>>) =>
    async (args: A) => {
      try {
        await ready(hcu);
        return await fn(args);
      } catch (err) {
        return errorResult(err);
      }
    };

  server.registerTool(
    "heating_overview",
    {
      title: "Heizung: Übersicht",
      description:
        "Zeigt alle Räume mit Ist- und Solltemperatur, Luftfeuchte, Ventilöffnung, Modus und aktivem Profil sowie den Eco-/Urlaubsstatus des ganzen Zuhauses.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    wrap(async () => {
      const rooms = heatingRooms(hcu.state);
      const climate = homeClimate(hcu.state);
      const lines = rooms.length
        ? rooms.map(roomLine)
        : ["Noch keine Heizräume angelegt. Räume und Thermostate werden in der Homematic IP App eingerichtet."];
      const home =
        `Abwesenheit/Urlaub: ${ABSENCE_DE[climate.absenceType ?? ""] ?? climate.absenceType ?? "–"}` +
        (climate.absenceEndTime ? ` bis ${climate.absenceEndTime.replace(/_/g, "-")}` : "") +
        (climate.ecoTemperature !== null ? `; Eco-Temperatur ${fmt(climate.ecoTemperature, "°C")}` : "");
      return text([...lines, "", home].join("\n"));
    }),
  );

  server.registerTool(
    "heating_room_details",
    {
      title: "Heizung: Raumdetails",
      description: "Alle Details zu einem Raum, inklusive Geräte (Erreichbarkeit, Batterie), Temperaturgrenzen und verfügbaren Heizprofilen.",
      inputSchema: { room: z.string().describe("Raumname oder Raum-ID, z. B. 'Wohnzimmer'") },
      annotations: READ_ONLY,
    },
    wrap(async ({ room }: { room: string }) => json(findRoom(hcu.state, room))),
  );

  server.registerTool(
    "heating_set_temperature",
    {
      title: "Heizung: Solltemperatur setzen",
      description:
        "Setzt die Solltemperatur eines Raums (in 0,5-°C-Schritten). Im Automatik-Modus gilt sie bis zum nächsten Schaltpunkt des Zeitprofils; für dauerhaft vorher heating_set_mode MANUAL setzen.",
      inputSchema: {
        room: z.string().describe("Raumname oder Raum-ID"),
        temperature: z.number().min(4.5).max(30.5).describe("Solltemperatur in °C"),
      },
      annotations: WRITE,
    },
    wrap(async ({ room, temperature }: { room: string; temperature: number }) => {
      const r = await heating.setTemperature(room, temperature);
      return text(`${r.room.name}: Solltemperatur auf ${fmt(r.temperature, "°C")} gesetzt.`);
    }),
  );

  server.registerTool(
    "heating_set_mode",
    {
      title: "Heizung: Modus setzen",
      description: "Schaltet einen Raum zwischen AUTOMATIC (folgt dem Zeitprofil) und MANUAL (feste Temperatur) um.",
      inputSchema: {
        room: z.string().describe("Raumname oder Raum-ID"),
        mode: z.enum(["AUTOMATIC", "MANUAL"]),
      },
      annotations: WRITE,
    },
    wrap(async ({ room, mode }: { room: string; mode: "AUTOMATIC" | "MANUAL" }) => {
      const r = await heating.setControlMode(room, mode);
      return text(`${r.name}: Modus auf ${MODE_DE[mode]} gestellt.`);
    }),
  );

  server.registerTool(
    "heating_set_profile",
    {
      title: "Heizung: Heizprofil wählen",
      description:
        "Aktiviert eines der in der App angelegten Zeitprofile eines Raums (Name, PROFILE_1 bis PROFILE_6 oder 1 bis 6). Die Zeitpläne selbst lassen sich über die API nicht bearbeiten.",
      inputSchema: {
        room: z.string().describe("Raumname oder Raum-ID"),
        profile: z.string().describe("Profilname oder Nummer"),
      },
      annotations: WRITE,
    },
    wrap(async ({ room, profile }: { room: string; profile: string }) => {
      const r = await heating.setProfile(room, profile);
      return text(`${r.room.name}: Profil "${r.profile.name}" aktiviert.`);
    }),
  );

  server.registerTool(
    "heating_boost",
    {
      title: "Heizung: Boost",
      description: "Startet oder stoppt den Boost (Ventile kurz voll auf) in einem Raum.",
      inputSchema: { room: z.string(), on: z.boolean().default(true) },
      annotations: WRITE,
    },
    wrap(async ({ room, on }: { room: string; on: boolean }) => {
      const r = await heating.setBoost(room, on);
      return text(`${r.name}: Boost ${on ? "gestartet" : "beendet"}.`);
    }),
  );

  server.registerTool(
    "heating_party_mode",
    {
      title: "Heizung: Party-Modus",
      description: "Hält in einem Raum eine feste Temperatur bis zu einem Endzeitpunkt (Zeit der HCU, Format JJJJ-MM-TT HH:MM).",
      inputSchema: {
        room: z.string(),
        temperature: z.number().min(5).max(30),
        end_time: z.string().describe("z. B. 2026-12-24 23:00"),
      },
      annotations: WRITE,
    },
    wrap(async ({ room, temperature, end_time }: { room: string; temperature: number; end_time: string }) => {
      const r = await heating.activateParty(room, temperature, end_time);
      return text(`${r.name}: Party-Modus mit ${fmt(temperature, "°C")} bis ${end_time}.`);
    }),
  );

  server.registerTool(
    "heating_eco_mode",
    {
      title: "Heizung: Eco-/Abwesenheitsmodus",
      description:
        "Schaltet den Eco-Modus für das ganze Zuhause ein oder aus. Ohne Dauer/Zeit dauerhaft; mit minutes für eine Dauer; mit end_time bis zu einem Zeitpunkt; mit start_time und end_time geplant.",
      inputSchema: {
        on: z.boolean(),
        minutes: z.number().int().positive().optional(),
        end_time: z.string().optional().describe("JJJJ-MM-TT HH:MM"),
        start_time: z.string().optional().describe("JJJJ-MM-TT HH:MM, nur zusammen mit end_time"),
      },
      annotations: WRITE,
    },
    wrap(async (a: { on: boolean; minutes?: number; end_time?: string; start_time?: string }) => {
      if (!a.on) {
        await heating.deactivateAbsence();
        return text("Eco-Modus ausgeschaltet, die Räume folgen wieder ihren Profilen.");
      }
      return text(await heating.activateAbsence({ minutes: a.minutes, endTime: a.end_time, startTime: a.start_time }));
    }),
  );

  server.registerTool(
    "heating_vacation_mode",
    {
      title: "Heizung: Urlaubsmodus",
      description: "Schaltet den Urlaubsmodus (feste Temperatur im ganzen Zuhause) ein oder aus. Zeiten im Format JJJJ-MM-TT HH:MM.",
      inputSchema: {
        on: z.boolean(),
        temperature: z.number().min(5).max(30).optional().describe("Pflicht beim Einschalten"),
        end_time: z.string().optional().describe("Pflicht beim Einschalten"),
        start_time: z.string().optional().describe("Optional, für einen geplanten Urlaub"),
      },
      annotations: WRITE,
    },
    wrap(async (a: { on: boolean; temperature?: number; end_time?: string; start_time?: string }) => {
      if (!a.on) {
        await heating.deactivateVacation();
        return text("Urlaubsmodus beendet.");
      }
      if (a.temperature === undefined || !a.end_time) {
        throw new Error("Zum Einschalten werden temperature und end_time gebraucht.");
      }
      return text(await heating.activateVacation(a.temperature, a.end_time, a.start_time));
    }),
  );

  server.registerTool(
    "hcu_devices",
    {
      title: "HCU: Geräteliste",
      description: "Listet alle angelernten Geräte mit Name, Modell, Raum, Erreichbarkeit und Batteriestatus.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    wrap(async () => {
      const roomOf = new Map<string, string>();
      for (const g of Object.values(hcu.state.groups)) {
        if (g?.type !== "META") continue;
        for (const ref of g.channels ?? []) roomOf.set(ref.deviceId, g.label);
      }
      const devices = Object.values(hcu.state.devices).map((d: any) => {
        const base = d.functionalChannels?.["0"] ?? {};
        return {
          id: d.id,
          name: d.label || "(ohne Namen)",
          model: d.modelType,
          type: d.type,
          room: roomOf.get(d.id) ?? null,
          reachable: typeof base.unreach === "boolean" ? !base.unreach : null,
          lowBattery: base.lowBat ?? null,
          firmware: d.firmwareVersion ?? null,
        };
      });
      return json(devices);
    }),
  );

  server.registerTool(
    "hcu_raw_state",
    {
      title: "HCU: Rohzustand",
      description:
        "Liefert den rohen Systemzustand eines Geräts, einer Gruppe oder des Home-Objekts, z. B. um Felder für hcu_request herauszufinden.",
      inputSchema: {
        kind: z.enum(["device", "group", "home"]),
        id: z.string().optional().describe("Geräte- oder Gruppen-ID (nicht nötig bei home)"),
      },
      annotations: READ_ONLY,
    },
    wrap(async ({ kind, id }: { kind: "device" | "group" | "home"; id?: string }) => {
      if (kind === "home") return json(hcu.state.home);
      const map = kind === "device" ? hcu.state.devices : hcu.state.groups;
      if (!id || !map[id]) throw new Error(`${kind === "device" ? "Gerät" : "Gruppe"} "${id ?? ""}" nicht gefunden.`);
      return json(map[id]);
    }),
  );

  server.registerTool(
    "hcu_request",
    {
      title: "HCU: Connect-API-Aufruf",
      description:
        "Sendet einen dokumentierten Homematic-IP-Systembefehl (HMIP_SYSTEM_REQUEST), z. B. /hmip/device/control/setSwitchState. " +
        "Erlaubt sind Geräte-, Gruppen-, Heizungs- und Regel-Pfade. Alarmanlage, Schlösser und Garagentor nur, wenn der Server mit HCU_ALLOW_SECURITY=true läuft.",
      inputSchema: {
        path: z.string().describe("z. B. /hmip/device/control/setSwitchState"),
        body: z.record(z.string(), z.any()).default({}).describe("Parameter laut Connect-API-Doku"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    wrap(async ({ path, body }: { path: string; body: Record<string, unknown> }) => {
      if (!isPathAllowed(path, opts.allowSecurity === true)) {
        throw new Error(`Pfad ${path} ist für dieses Werkzeug nicht freigegeben.`);
      }
      const result = await hcu.systemRequest(path, body);
      return text(`OK (${path})${result ? "\n" + JSON.stringify(result, null, 2) : ""}`);
    }),
  );
  const scheduler = opts.scheduler;
  if (scheduler) {
    const periodSchema = z.object({
      days: z
        .union([z.enum(["täglich", "werktags", "wochenende"]), z.array(z.enum(DAY_KEYS)).min(1)])
        .describe('"täglich", "werktags", "wochenende" oder Liste wie ["mo","mi","fr"]'),
      from: z.string().describe("Beginn HH:MM"),
      to: z.string().describe("Ende HH:MM (darf über Mitternacht gehen, z. B. 22:00 bis 06:00)"),
      temperature: z.number().describe("Temperatur in °C"),
    });

    server.registerTool(
      "heating_schedule",
      {
        title: "Heizplan: anzeigen",
        description:
          "Zeigt den Heizplan des Servers (Zeiträume und Temperaturen pro Raum) und was er gerade in jedem Raum tut. " +
          "Der Plan ersetzt die Zeitprofile der HCU, die über die Schnittstelle nicht bearbeitbar sind.",
        inputSchema: {},
        annotations: READ_ONLY,
      },
      wrap(async () => text(describeSchedule(scheduler.data, await scheduler.tick(), (r) => scheduler.stopFor(r)))),
    );

    server.registerTool(
      "heating_schedule_set_room",
      {
        title: "Heizplan: Raum festlegen",
        description:
          "Legt den Heizplan eines Raums fest (ersetzt den bisherigen). base gilt außerhalb aller Zeiträume, bei Überschneidung gewinnt der erste Zeitraum. " +
          "Aufheizen beginnt automatisch um die Vorlaufzeit früher (Fußbodenheizung ist träge), Absenken pünktlich. " +
          "Gesteuert werden nur Räume im Modus Automatik; eine Änderung von Hand gilt bis zum nächsten Wechsel im Plan, höchstens 4 Stunden.",
        inputSchema: {
          room: z.string().describe("Raumname, z. B. 'Wohnzimmer'"),
          base: z.number().describe("Grundtemperatur in °C"),
          periods: z.array(periodSchema).default([]),
          leadMinutes: z.number().int().optional().describe("Eigener Vorlauf für diesen Raum in Minuten"),
        },
        annotations: WRITE,
      },
      wrap(async (args: { room: string; base: number; periods: RoomSchedule["periods"]; leadMinutes?: number }) => {
        const room = findRoom(hcu.state, args.room);
        scheduler.setRoom(room.name, { base: args.base, periods: args.periods, leadMinutes: args.leadMinutes });
        const status = await scheduler.tick();
        const hint = scheduler.data.enabled ? "" : "\nHinweis: Der Heizplan ist noch AUS (heating_schedule_enable).";
        const roomOnly = { ...scheduler.data, rooms: { [roomKey(room.name)]: scheduler.data.rooms[roomKey(room.name)] } };
        return text(describeSchedule(roomOnly, status) + hint);
      }),
    );

    server.registerTool(
      "heating_schedule_remove_room",
      {
        title: "Heizplan: Raum entfernen",
        description: "Nimmt einen Raum aus dem Heizplan. Der Raum behält seine aktuelle Temperatur und folgt danach wieder dem HCU-Profil.",
        inputSchema: { room: z.string() },
        annotations: WRITE,
      },
      wrap(async ({ room }: { room: string }) => {
        const name = (() => {
          try {
            return findRoom(hcu.state, room).name;
          } catch {
            return room;
          }
        })();
        return text(scheduler.removeRoom(name) ? `${roomKey(name)} ist nicht mehr im Heizplan.` : `${roomKey(name)} war nicht im Heizplan.`);
      }),
    );

    server.registerTool(
      "heating_schedule_enable",
      {
        title: "Heizplan: ein/aus",
        description: "Schaltet den Heizplan des Servers ein oder aus und setzt optional den allgemeinen Vorlauf (Minuten, die früher aufgeheizt wird).",
        inputSchema: {
          enabled: z.boolean(),
          leadMinutes: z.number().int().optional().describe("Allgemeiner Vorlauf in Minuten, Standard 90"),
        },
        annotations: WRITE,
      },
      wrap(async ({ enabled, leadMinutes }: { enabled: boolean; leadMinutes?: number }) => {
        scheduler.setEnabled(enabled, leadMinutes);
        return text(describeSchedule(scheduler.data, await scheduler.tick(), (r) => scheduler.stopFor(r)));
      }),
    );
  }
  const ai = opts.ai;
  const presence = opts.presence;
  if (presence) {
    server.registerTool(
      "presence_status",
      {
        title: "Anwesenheit: Stand und Meldungen",
        description:
          "Zeigt, wer laut iOS-App zu Hause oder unterwegs ist (Zustand, seit wann, letzte Meldung), ob gerade abgesenkt wird, und die letzten Meldungen der Geräte. Mit remove kann ein veralteter Gerätename entfernt werden.",
        inputSchema: { count: z.coerce.number().int().min(1).max(200).default(30), remove: z.string().optional() },
        annotations: WRITE,
      },
      async ({ count, remove }: { count: number; remove?: string }) => {
        const out: string[] = [];
        if (remove) out.push(presence.remove(remove) ? `Entfernt: ${remove}` : `Nicht gefunden: ${remove}`);
        const d = presence.data;
        out.push(`Absenkung jetzt: ${presence.setback()} °C (Einstellungen: ${JSON.stringify(d.settings)})`);
        out.push("Personen:");
        for (const [dev, p] of Object.entries(d.people)) out.push(`- ${dev}: ${p.state} seit ${p.since}, letzte Meldung ${p.lastReport ?? "unbekannt"}`);
        out.push(`Letzte Meldungen (UTC, neueste zuerst):`);
        for (const e of (d.events ?? []).slice(-count).reverse()) out.push(`- ${e.at} ${e.device}: ${e.state}${e.changed ? " (Wechsel)" : ""}`);
        if (!(d.events ?? []).length) out.push("- noch keine aufgezeichnet (Aufzeichnung ab Version 0.8.4)");
        return text(out.join("\n"));
      },
    );
  }

  if (ai) {
    server.registerTool(
      "heating_regulation",
      {
        title: "Heizung: Regelgüte",
        description:
          "Bewertet pro Raum, wie gut das Thermostat sein Soll hält (zu warm, zu kalt, schwankt, gut), aus dem 15-Minuten-Verlauf mit Ist, Soll und Heizanforderung. Mit Hinweisen auf mögliche Ursachen.",
        inputSchema: { hours: z.number().int().min(4).max(168).default(48) },
        annotations: READ_ONLY,
      },
      async ({ hours }: { hours: number }) => {
        const rooms = [...new Set(ai.samples.map((s) => s.room))];
        if (!rooms.length) return text("Noch keine Messwerte aufgezeichnet.");
        return text(describeRegulation(rooms.map((r) => analyzeRegulation(ai.samples, r, hours, Date.now(), ai.data.knownWarmRooms))));
      },
    );

    server.registerTool(
      "ai_memory",
      {
        title: "KI-Manager: Notizen und Erinnerungen",
        description:
          "Notizen und Erinnerungen des KI-Managers verwalten. action: list | add_note (text, höchstens 2000 Zeichen) | update_note (id, text) | delete_note (id) | add_reminder (time 'JJJJ-MM-TT HH:MM' Ortszeit, text = Aufgabe; zur Zeit meldet sich die KI von selbst mit einer Zusammenfassung in der App) | cancel_reminder (id) | daily (Tageswerte, text = Raum optional, days).",
        inputSchema: {
          action: z.enum(["list", "add_note", "update_note", "delete_note", "add_reminder", "cancel_reminder", "daily"]),
          text: z.string().max(2000).optional(),
          id: z.coerce.number().int().optional(),
          time: z.string().optional(),
          days: z.coerce.number().int().min(1).max(180).optional(),
        },
        annotations: WRITE,
      },
      async (a: { action: string; text?: string; id?: number; time?: string; days?: number }) => {
        try {
          if (a.action === "list") {
            const d = ai.data;
            const notes = (d.notes ?? []).map((n) => `- [${n.id}] ${n.at}: ${n.text}`);
            const rem = (d.reminders ?? []).map((r) => `- [${r.id}] ${r.due}${r.doneAt ? " (erledigt)" : ""}: ${r.task}`);
            return text(`Notizen:\n${notes.join("\n") || "- keine"}\n\nErinnerungen:\n${rem.join("\n") || "- keine"}`);
          }
          const map: Record<string, [string, unknown]> = {
            add_note: ["save_note", { text: a.text }],
            update_note: ["update_note", { id: a.id, text: a.text }],
            delete_note: ["delete_note", { id: a.id }],
            add_reminder: ["set_reminder", { time: a.time, task: a.text }],
            cancel_reminder: ["cancel_reminder", { id: a.id }],
            daily: ["get_daily", { room: a.text, days: a.days }],
          };
          const [name, input] = map[a.action];
          return text(ai.memoryTool(name, input) ?? "?");
        } catch (err) {
          return errorResult(err);
        }
      },
    );

    server.registerTool(
      "ai_manager_status",
      {
        title: "KI-Manager: Protokoll",
        description: "Zeigt, ob der KI-Manager läuft, die Wünsche des Haushalts und die letzten Durchläufe mit allen Änderungen und Begründungen.",
        inputSchema: { count: z.number().int().min(1).max(50).default(10) },
        annotations: READ_ONLY,
      },
      async ({ count }: { count: number }) => {
        const key = ai.hasKey ? "" : "\nHinweis: Noch kein Claude-API-Schlüssel in HCUweb hinterlegt.";
        return text(describeAiLog(ai.data, count) + key);
      },
    );

    server.registerTool(
      "ai_manager_settings",
      {
        title: "KI-Manager: Einstellungen",
        description:
          "Schaltet den KI-Manager ein/aus und ändert Wünsche des Haushalts (Freitext, ersetzt die bisherigen), Abstand der Durchläufe und den erlaubten Temperaturbereich.",
        inputSchema: {
          enabled: z.boolean().optional(),
          wishes: z.string().max(2000).optional(),
          intervalMinutes: z.number().int().optional(),
          minTemperature: z.number().optional(),
          maxTemperature: z.number().optional(),
          knownWarmRooms: z
            .preprocess((v) => (typeof v === "string" ? (v.trim().startsWith("[") ? JSON.parse(v) : v.split(",").map((x) => x.trim()).filter(Boolean)) : v), z.array(z.string()))
            .optional().describe("Räume, die bekanntermaßen ohne eigenes Heizen warm werden (vor Ort geprüft); ersetzt die Liste"),
          knownFacts: z.string().max(1000).optional().describe("Weitere vor Ort geklärte Fakten, die die KI nicht erneut als Problem melden soll"),
        },
        annotations: WRITE,
      },
      async (args: {
        enabled?: boolean;
        wishes?: string;
        intervalMinutes?: number;
        minTemperature?: number;
        maxTemperature?: number;
        knownWarmRooms?: string[];
        knownFacts?: string;
      }) => {
        try {
          const patch = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
          return text(describeAiLog(ai.update(patch), 3));
        } catch (err) {
          return errorResult(err);
        }
      },
    );

    server.registerTool(
      "ai_manager_run",
      {
        title: "KI-Manager: jetzt prüfen",
        description: "Startet sofort einen Durchlauf des KI-Managers (kostet einen Claude-API-Aufruf) und zeigt das Ergebnis.",
        inputSchema: {},
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      },
      wrap(async () => {
        const e = await ai.run("von Hand");
        const changes = e.changes.map((c) => `\n- ${c.room}: ${c.what} (${c.reason})`).join("");
        return text(`${e.error ? `Fehler: ${e.error}\n` : ""}${e.summary}${changes}`);
      }),
    );
  }
  const updater = opts.updater;
  if (updater) {
    server.registerTool(
      "server_update",
      {
        title: "Server: Update",
        description:
          "Prüft, ob es eine neue Version dieses Servers gibt, und installiert sie auf Wunsch (der Server startet dann kurz neu, Verbindung ist nach wenigen Sekunden wieder da).",
        inputSchema: { install: z.boolean().default(false).describe("true = gleich installieren") },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      },
      async ({ install }: { install: boolean }) => text(await updater.check(install)),
    );
  }
}
