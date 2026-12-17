/**
 * Konfigurationsseite des Plugins in HCUweb (CONFIG_TEMPLATE / CONFIG_UPDATE der Connect API).
 */
import type { Json } from "./hcu/state.js";
import type { JsonStore } from "./store.js";
import { newPin, type Settings } from "./config.js";
import type { TunnelManager } from "./tunnel.js";
import type { AiManager } from "./ai-manager.js";
import type { Updater } from "./update/updater.js";

const truthy = (v: unknown) => v === true || v === "true";

export function configTemplate(
  settings: JsonStore<Settings>,
  tunnel: TunnelManager,
  port: number,
  devices: Array<{ device: string; since: number }> = [],
  ai?: AiManager,
  updater?: Updater,
  versions: { app: string; image: string } = { app: "", image: "" },
): Json {
  const s = settings.get();
  return {
    groups: {
      access: { friendlyName: "Anmeldung", description: "Zugang für Claude und Apps", order: 1 },
      remote: { friendlyName: "Fernzugriff (Cloudflare)", description: "Erreichbarkeit von außerhalb des Heimnetzes", order: 2 },
      ai: { friendlyName: "KI-Manager (Claude)", description: "Claude passt den Heizplan selbst an", order: 3 },
      update: { friendlyName: "Updates", description: "Neue Versionen holt sich das Plugin selbst von GitHub", order: 4 },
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
      anthropicApiKey: {
        dataType: "PASSWORD",
        friendlyName: "Claude-API-Schlüssel",
        description: s.anthropicApiKey
          ? "Ein Schlüssel ist gespeichert. Leer lassen = unverändert, 'aus' = Schlüssel entfernen."
          : "Schlüssel aus console.anthropic.com (API Keys) einfügen.",
        currentValue: "",
        groupId: "ai",
        order: 1,
      },
      aiEnabled: {
        dataType: "BOOLEAN",
        friendlyName: "KI-Manager eingeschaltet",
        defaultValue: "false",
        currentValue: String(ai?.data.enabled ?? false),
        groupId: "ai",
        order: 2,
      },
      aiStatus: {
        dataType: "READONLY",
        friendlyName: "Letzter Durchlauf",
        currentValue: (() => {
          const last = ai?.data.log.at(-1);
          if (!last) return "noch keiner";
          return `${new Date(last.at).toLocaleString("de-DE", { timeZone: "Europe/Berlin" })}: ${last.error ? `Fehler: ${last.error}` : last.summary}`.slice(0, 250);
        })(),
        groupId: "ai",
        order: 3,
      },
      githubToken: {
        dataType: "PASSWORD",
        friendlyName: "GitHub-Lese-Token",
        description: s.githubToken
          ? "Ein Token ist gespeichert. Leer lassen = unverändert, 'aus' = Token entfernen."
          : "Fine-grained Token mit Lesezugriff (Contents: Read) auf das Repo hcu-mcp-server einfügen.",
        currentValue: "",
        groupId: "update",
        order: 1,
      },
      autoUpdate: {
        dataType: "BOOLEAN",
        friendlyName: "Updates automatisch installieren",
        defaultValue: "true",
        currentValue: String(s.autoUpdate),
        groupId: "update",
        order: 2,
      },
      updateNow: {
        dataType: "BOOLEAN",
        friendlyName: "Jetzt nach Updates suchen",
        defaultValue: "false",
        currentValue: "false",
        groupId: "update",
        order: 3,
      },
      updateStatus: {
        dataType: "READONLY",
        friendlyName: "Version und letzter Stand",
        currentValue:
          `App ${versions.app}, Plugin ${versions.image}. ` +
          (updater?.status.lastCheck
            ? `${new Date(updater.status.lastCheck).toLocaleString("de-DE", { timeZone: "Europe/Berlin" })}: ${updater.status.result}`
            : "Noch nicht geprüft."),
        groupId: "update",
        order: 4,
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
  ai?: AiManager,
  updater?: Updater,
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
  if (typeof props.anthropicApiKey === "string" && props.anthropicApiKey.trim()) {
    const k = props.anthropicApiKey.trim();
    patch.anthropicApiKey = k.toLowerCase() === "aus" ? "" : k;
    notes.push(patch.anthropicApiKey ? "Claude-API-Schlüssel gespeichert." : "Claude-API-Schlüssel entfernt.");
  }
  if (ai && props.aiEnabled !== undefined && truthy(props.aiEnabled) !== ai.data.enabled) {
    ai.update({ enabled: truthy(props.aiEnabled) });
    notes.push(truthy(props.aiEnabled) ? "KI-Manager eingeschaltet." : "KI-Manager ausgeschaltet.");
  }
  if (typeof props.githubToken === "string" && props.githubToken.trim()) {
    const t = props.githubToken.trim();
    patch.githubToken = t.toLowerCase() === "aus" ? "" : t;
    notes.push(patch.githubToken ? "GitHub-Token gespeichert." : "GitHub-Token entfernt.");
  }
  if (props.autoUpdate !== undefined) patch.autoUpdate = truthy(props.autoUpdate);
  const s = settings.update(patch);
  tunnel.configure(s.tunnelToken);
  if (updater && (truthy(props.updateNow) || patch.githubToken)) {
    void updater.check(true);
    notes.push("Suche nach Updates läuft, Ergebnis steht gleich unter Updates.");
  }
  return notes.join(" ") || undefined;
}
