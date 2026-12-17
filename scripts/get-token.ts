/**
 * Holt einmalig ein Connect-API-Token für den Betrieb außerhalb der HCU (Remote-Plugin).
 *
 *   npm run token -- <hcu-host> <aktivierungsschlüssel> [datei]
 *   z. B. npm run token -- hcu1-ABCD.local ABC123 authtoken.txt
 *
 * Den Aktivierungsschlüssel erzeugst du in HCUweb unter "Entwicklermodus".
 * Für ein auf der HCU installiertes Plugin ist das NICHT nötig: dort legt die HCU das Token selbst an.
 */
import { request } from "node:https";
import { writeFileSync } from "node:fs";

const PLUGIN_ID = process.env.HCU_PLUGIN_ID ?? "io.github.marvmrz.hcu-mcp";

function post(host: string, path: string, body: unknown): Promise<any> {
  const data = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host,
        port: 6969,
        path,
        method: "POST",
        rejectUnauthorized: false, // selbstsigniertes Zertifikat der HCU
        headers: { "content-type": "application/json", VERSION: "12", "content-length": Buffer.byteLength(data) },
      },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          if ((res.statusCode ?? 500) >= 300) return reject(new Error(`HTTP ${res.statusCode}: ${raw}`));
          try {
            resolve(raw ? JSON.parse(raw) : {});
          } catch {
            reject(new Error(`Unerwartete Antwort: ${raw}`));
          }
        });
      },
    );
    req.on("error", reject);
    req.end(data);
  });
}

async function main() {
  const [host, activationKey, file = "authtoken.txt"] = process.argv.slice(2);
  if (!host || !activationKey) {
    console.error("Aufruf: npm run token -- <hcu-host> <aktivierungsschlüssel> [datei]");
    process.exit(2);
  }
  const { authToken } = await post(host, "/hmip/auth/requestConnectApiAuthToken", {
    activationKey,
    pluginId: PLUGIN_ID,
    friendlyName: { de: "Claude MCP (Heizung)", en: "Claude MCP (heating)" },
  });
  if (!authToken) throw new Error("Die HCU hat kein Token geliefert.");
  const { clientId } = await post(host, "/hmip/auth/confirmConnectApiAuthToken", { activationKey, authToken });
  writeFileSync(file, authToken + "\n", { mode: 0o600 });
  console.log(`Token gespeichert in ${file} (Client-ID ${clientId}). Bitte nicht weitergeben.`);
}

main().catch((err) => {
  console.error(`Fehler: ${err.message}`);
  process.exit(1);
});
