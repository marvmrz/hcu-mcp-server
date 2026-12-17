/**
 * Zwischenspeicher für den Homematic-IP-Systemzustand.
 *
 * Wird einmal per /hmip/home/getSystemState gefüllt und danach über
 * HMIP_SYSTEM_EVENT-Nachrichten aktuell gehalten (siehe Connect API Doku, Kapitel 3.3 und 6.9).
 */

export type Json = Record<string, any>;

export interface SystemState {
  devices: Record<string, Json>;
  groups: Record<string, Json>;
  clients: Record<string, Json>;
  home: Json;
}

export function emptyState(): SystemState {
  return { devices: {}, groups: {}, clients: {}, home: {} };
}

export function stateFromResponse(body: Json | undefined): SystemState {
  return {
    devices: { ...(body?.devices ?? {}) },
    groups: { ...(body?.groups ?? {}) },
    clients: { ...(body?.clients ?? {}) },
    home: { ...(body?.home ?? {}) },
  };
}

/** Wendet eine eventTransaction aus einem HMIP_SYSTEM_EVENT auf den Zustand an. */
export function applyEventTransaction(state: SystemState, transaction: Json | undefined): void {
  const events: Record<string, Json> = transaction?.events ?? {};
  const ordered = Object.keys(events).sort((a, b) => Number(a) - Number(b));
  for (const key of ordered) {
    const ev = events[key];
    switch (ev?.pushEventType) {
      case "HOME_CHANGED":
        if (ev.home) state.home = ev.home;
        break;
      case "DEVICE_ADDED":
      case "DEVICE_CHANGED":
        if (ev.device?.id) state.devices[ev.device.id] = ev.device;
        break;
      case "DEVICE_REMOVED":
        if (ev.id) delete state.devices[ev.id];
        break;
      case "GROUP_ADDED":
      case "GROUP_CHANGED":
        if (ev.group?.id) state.groups[ev.group.id] = ev.group;
        break;
      case "GROUP_REMOVED":
        if (ev.id) delete state.groups[ev.id];
        break;
      case "CLIENT_ADDED":
      case "CLIENT_CHANGED":
        if (ev.client?.id) state.clients[ev.client.id] = ev.client;
        break;
      case "CLIENT_REMOVED":
        if (ev.id) delete state.clients[ev.id];
        break;
      default:
        // z. B. SECURITY_JOURNAL_CHANGED: für den Zustand nicht relevant
        break;
    }
  }
}
