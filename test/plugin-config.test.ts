import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSettings } from "../src/config.js";
import { applyConfigUpdate, configTemplate } from "../src/plugin-config.js";
import { TunnelManager } from "../src/tunnel.js";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cfg-"));
  // Platzhalter statt cloudflared, damit kein echter Tunnel startet
  const bin = join(dir, "fake-cloudflared");
  writeFileSync(bin, "#!/bin/sh\necho 'INF Registered tunnel connection'\nsleep 30\n");
  chmodSync(bin, 0o755);
  const settings = loadSettings(dir, {});
  const tunnel = new TunnelManager(bin, () => {});
  return { settings, tunnel };
}

describe("Plugin-Konfiguration in HCUweb", () => {
  it("erzeugt PIN und Schlüssel beim ersten Start", () => {
    const { settings } = setup();
    expect(settings.get().pin).toMatch(/^\d{8}$/);
    expect(settings.get().mcpSecret.length).toBeGreaterThanOrEqual(24);
  });

  it("zeigt das Tunnel-Token nie an", () => {
    const { settings, tunnel } = setup();
    settings.update({ tunnelToken: "geheim" });
    const tpl = configTemplate(settings, tunnel, 8420);
    expect(tpl.properties.tunnelToken.currentValue).toBe("");
    expect(JSON.stringify(tpl)).not.toContain("geheim");
    expect(tpl.properties.loginPin.currentValue).toBe(settings.get().pin);
  });

  it("speichert Token und Adresse, leeres Token bleibt unverändert", async () => {
    const { settings, tunnel } = setup();
    applyConfigUpdate({ tunnelToken: "tok1", publicUrl: "https://hcu.example.de/" }, settings, tunnel, () => {});
    expect(settings.get()).toMatchObject({ tunnelToken: "tok1", publicUrl: "https://hcu.example.de" });
    await new Promise((r) => setTimeout(r, 300));
    expect(tunnel.status).toBe("verbunden");
    applyConfigUpdate({ tunnelToken: "", publicUrl: "https://hcu.example.de" }, settings, tunnel, () => {});
    expect(settings.get().tunnelToken).toBe("tok1");
    applyConfigUpdate({ tunnelToken: "aus" }, settings, tunnel, () => {});
    expect(settings.get().tunnelToken).toBe("");
    expect(tunnel.status).toBe("aus");
  });

  it("lehnt Adressen ohne https ab", () => {
    const { settings, tunnel } = setup();
    expect(() => applyConfigUpdate({ publicUrl: "http://hcu.example.de" }, settings, tunnel, () => {})).toThrow();
  });

  it("neue PIN meldet alle ab", () => {
    const { settings, tunnel } = setup();
    const old = settings.get().pin;
    let revoked = false;
    applyConfigUpdate({ resetPin: "true" }, settings, tunnel, () => (revoked = true));
    expect(revoked).toBe(true);
    expect(settings.get().pin).not.toBe(old);
    tunnel.stop();
  });
});
