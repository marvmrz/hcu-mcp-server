/**
 * MCP-Werkzeuge. Namen auf Englisch (stabil für Clients), Beschreibungen und
 * Antworten auf Deutsch.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { HcuClient } from "../hcu/client.js";
import { HeatingService, findRoom, heatingRooms, homeClimate, type HeatingRoom } from "../heating.js";

export interface ToolOptions {
  /** Erlaubt hcu_request auch für Alarmanlage, Türschlösser und Garagentore. */
  allowSecurity?: boolean;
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
}
