/**
 * Konfigurationsseite des Plugins in HCUweb (CONFIG_TEMPLATE / CONFIG_UPDATE der Connect API).
 */
import type { Json } from "./hcu/state.js";
import type { JsonStore } from "./store.js";
import { newPin, type Settings } from "./config.js";
import type { TunnelManager } from "./tunnel.js";

const truthy = (v: unknown) => v === true || v === "true";

export function configTemplate(
  settings: JsonStore<Settings>,
  tunnel: TunnelManager,
  port: number,
  devices: Array<{ device: string; since: number }> = [],
): Json {
  const s = settings.get();
  return {
    groups: {
      access: { friendlyName: "Anmeldung", description: "Zugang für Claude und Apps", order: 1 },
      remote: { friendlyName: "Fernzugriff (Cloudflare)", description: "Erreichbarkeit von außerhalb des Heimnetzes", order: 2 },
    },
    properties: {
      loginPin: {
        dataType: "READONLY",
        friendlyName: "Anmelde-PIN",
        description: "Diese PIN wird beim Verbinden von Claude oder der App abgefragt.",
        currentValue: s.pin,
        groupId: "access",
        order: 1,
      },
      resetPin: {
        dataType: "BOOLEAN",
        friendlyName: "Neue PIN erzeugen und alle abmelden",
        defaultValue: "false",
        currentValue: "false",
        groupId: "access",
        order: 2,
      },
      devices: {
        dataType: "READONLY",
        friendlyName: "Angemeldete Zugänge",
        currentValue: devices.length
          ? devices.map((d) => `${d.device} (seit ${new Date(d.since).toLocaleDateString("de-DE")})`).join(", ")
          : "keine",
        groupId: "access",
        order: 4,
      },
      mcpSecret: {
        dataType: "READONLY",
        friendlyName: "Schlüssel fürs Heimnetz",
        description: `Für direkte Verbindungen im Heimnetz: http://<HCU>:${port}/mcp mit "Authorization: Bearer <Schlüssel>".`,
        currentValue: s.mcpSecret,
        groupId: "access",
        order: 3,
      },
      tunnelToken: {
        dataType: "PASSWORD",
        friendlyName: "Cloudflare-Tunnel-Token",
        description: s.tunnelToken
          ? "Ein Token ist gespeichert. Leer lassen = unverändert, 'aus' = Tunnel entfernen."
          : "Token aus Cloudflare (Zero Trust > Networks > Tunnels) einfügen.",
        currentValue: "",
        groupId: "remote",
        order: 1,
      },
      publicUrl: {
        dataType: "STRING",
        friendlyName: "Öffentliche Adresse",
        description: "Der Hostname aus Cloudflare, z. B. https://hcu.example.de",
        currentValue: s.publicUrl,
        groupId: "remote",
        order: 2,
      },
      tunnelStatus: {
        dataType: "READONLY",
        friendlyName: "Tunnel-Status",
        currentValue: tunnel.lastError && tunnel.status !== "verbunden" ? `${tunnel.status}: ${tunnel.lastError}` : tunnel.status,
        groupId: "remote",
        order: 3,
      },
    },
  };
}

/** Übernimmt Änderungen aus HCUweb. Gibt eine Meldung für HCUweb zurück. */
export function applyConfigUpdate(
  props: Json,
  settings: JsonStore<Settings>,
  tunnel: TunnelManager,
  onPinReset: () => void,
): string | void {
  const patch: Partial<Settings> = {};
  const notes: string[] = [];

  if (truthy(props.resetPin)) {
    patch.pin = newPin();
    onPinReset();
    notes.push("Neue PIN erzeugt, alle Verbindungen wurden abgemeldet.");
  }
  if (typeof props.tunnelToken === "string" && props.tunnelToken.trim()) {
    // Akzeptiert auch die ganze Befehlszeile aus dem Cloudflare-Dashboard und nimmt nur den Token heraus.
    const raw = props.tunnelToken.trim();
    const t = raw.split(/\s+/).reverse().find((w) => w.startsWith("eyJ")) ?? raw;
    patch.tunnelToken = t.toLowerCase() === "aus" ? "" : t;
    notes.push(patch.tunnelToken ? "Tunnel-Token gespeichert, Tunnel startet." : "Tunnel entfernt.");
  }
  if (typeof props.publicUrl === "string") {
    const u = props.publicUrl.trim().replace(/\/+$/, "");
    if (u && !/^https:\/\/[^/\s]+$/.test(u)) throw new Error("Öffentliche Adresse muss mit https:// beginnen und darf keinen Pfad haben.");
    patch.publicUrl = u;
  }
  const s = settings.update(patch);
  tunnel.configure(s.tunnelToken);
  return notes.join(" ") || undefined;
}
