# hcu-mcp-server

MCP-Server für die **Homematic IP Home Control Unit (HCU)**. Er spricht die offizielle
[Connect API](https://github.com/homematicip/connect-api) von eQ-3 und stellt Claude
Werkzeuge zum Lesen und Steuern bereit. Erster Schwerpunkt ist die **Heizung**.

## Was Claude damit kann

| Werkzeug | Zweck |
| --- | --- |
| `heating_overview` | Alle Räume: Ist/Soll, Luftfeuchte, Ventil, Modus, Profil; Eco/Urlaub des Zuhauses |
| `heating_room_details` | Ein Raum mit Geräten (Erreichbarkeit, Batterie), Grenzen und Profilen |
| `heating_set_temperature` | Solltemperatur setzen (0,5-°C-Schritte, Grenzen werden geprüft) |
| `heating_set_mode` | AUTOMATIC (Zeitprofil) oder MANUAL |
| `heating_set_profile` | Eines der in der App angelegten Zeitprofile aktivieren |
| `heating_boost` | Boost starten/stoppen |
| `heating_party_mode` | Feste Temperatur bis zu einem Zeitpunkt |
| `heating_eco_mode` | Eco/Abwesenheit fürs ganze Zuhause: dauerhaft, für Minuten, bis Zeitpunkt oder geplant |
| `heating_vacation_mode` | Urlaubsmodus mit Temperatur und Enddatum |
| `hcu_devices` | Alle Geräte mit Raum, Batterie, Erreichbarkeit |
| `hcu_raw_state` | Rohdaten eines Geräts, einer Gruppe oder des Zuhauses |
| `hcu_request` | Beliebiger dokumentierter Steuerbefehl (Alarm/Schlösser nur mit `HCU_ALLOW_SECURITY=true`) |

**Grenzen der Connect API:** Geräte anlernen, Räume anlegen, Geräte umbenennen, Zeitprofile
bearbeiten und Automationen erstellen geht nur in der Homematic IP App.

## Einrichtung

### 1. HCU in Betrieb nehmen (App)
1. HCU per LAN-Kabel an den Router, Strom anschließen.
2. In der Homematic IP App das Zuhause mit der HCU anlegen.
3. Räume anlegen, Heizkörperthermostate und Wandthermostate anlernen und den Räumen zuordnen.
4. Heizprofile (Zeitpläne) pro Raum einstellen. Profile mit Namen versehen, dann kann Claude sie per Name wählen.

### 2. Entwicklermodus (HCUweb)
1. HCUweb öffnen: `https://hcu1-XXXX.local` (XXXX = letzte vier Zeichen der SGTIN auf dem Etikett).
2. **Zuerst ein Backup erstellen.** Der Entwicklermodus lässt sich danach nur per Werksreset oder Backup-Import abschalten.
3. Entwicklermodus aktivieren.

### 3a. Als Plugin auf der HCU installieren (empfohlen, läuft ohne PC)
1. Plugin-Datei `hcu-mcp-<version>.tar.gz` besorgen: aus dem GitHub-Release (wird bei jedem Tag `v*` gebaut)
   oder selbst bauen mit `./scripts/build-plugin.sh` (braucht Docker).
2. In HCUweb unter Plugins hochladen und starten. Die HCU legt das Token selbst an.
3. In HCUweb die Plugin-Einstellungen öffnen: dort steht der **MCP-Zugangsschlüssel**.
4. Der MCP-Server läuft dann im Heimnetz unter `http://hcu1-XXXX.local:8420/mcp`
   (Schlüssel als `Authorization: Bearer <Schlüssel>` oder im Pfad `/mcp/<Schlüssel>`).

### 3b. Auf einem Rechner im selben Netz (zum Testen)
1. In HCUweb „WebSocket freigeben“ einschalten und einen Aktivierungsschlüssel erzeugen.
2. Token holen (bleibt lokal in der Datei):
   ```sh
   npm ci
   npm run token -- hcu1-XXXX.local <AKTIVIERUNGSSCHLÜSSEL> authtoken.txt
   ```
3. In Claude Desktop als lokalen MCP-Server eintragen (`claude_desktop_config.json`):
   ```json
   {
     "mcpServers": {
       "hcu": {
         "command": "npx",
         "args": ["tsx", "/pfad/zu/hcu-mcp-server/src/index.ts"],
         "env": { "HCU_HOST": "hcu1-XXXX.local", "HCU_TOKEN_FILE": "/pfad/zu/authtoken.txt" }
       }
     }
   }
   ```

### 4. Zugriff von unterwegs (offen)
Claude in der Cloud erreicht das Heimnetz nicht direkt. Geplant ist ein Tunnel
(z. B. Cloudflare Tunnel oder Tailscale Funnel), damit der Server als benutzerdefinierter
Connector in Claude eingetragen werden kann. Ob ein Tunnel-Client im HCU-Container läuft,
ist noch nicht getestet.

## Konfiguration (Umgebungsvariablen)

| Variable | Standard | Bedeutung |
| --- | --- | --- |
| `HCU_HOST` / `HCU_URL` | auf der HCU automatisch | Adresse der HCU, z. B. `hcu1-ABCD.local` |
| `HCU_TOKEN` / `HCU_TOKEN_FILE` | auf der HCU `/TOKEN` | Connect-API-Token |
| `HCU_PLUGIN_ID` | `io.github.marvmrz.hcu-mcp` | Plugin-ID (muss zum Token passen) |
| `MCP_TRANSPORT` | `http` auf der HCU, sonst `stdio` | Art der MCP-Verbindung |
| `MCP_PORT` | `8420` | HTTP-Port |
| `MCP_SECRET` | wird erzeugt (`/data/mcp-secret`) | Zugangsschlüssel für HTTP |
| `HCU_ALLOW_SECURITY` | `false` | Alarm, Schlösser, Garagentor über `hcu_request` erlauben |

## Entwicklung

```sh
npm ci
npm test        # Tests gegen eine simulierte HCU
npm run build
```
