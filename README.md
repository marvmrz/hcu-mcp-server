# hcu-mcp-server

MCP-Server für die **Homematic IP Home Control Unit (HCU)**. Er spricht die offizielle
[Connect API](https://github.com/homematicip/connect-api) von eQ-3 und stellt Claude
Werkzeuge zum Lesen und Steuern bereit. Erster Schwerpunkt ist die **Heizung**.

## Was Claude damit kann

| Werkzeug | Zweck |
| --- | --- |
| `heating_overview` | Alle Räume: Ist/Soll, Luftfeuchte, Ventil bzw. Relais (heizt an/aus), Modus, Profil; Eco/Urlaub des Zuhauses |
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
3. In HCUweb die Plugin-Einstellungen öffnen: dort stehen **Anmelde-PIN** und **Schlüssel fürs Heimnetz**.
4. Der MCP-Server läuft dann im Heimnetz unter `http://hcu1-XXXX.local:8420/mcp`
   (mit dem „Schlüssel fürs Heimnetz“ als `Authorization: Bearer <Schlüssel>`).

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

### 4. Fernzugriff über Cloudflare
Der Tunnel läuft im Plugin selbst (ausgehende Verbindung, keine Portfreigabe am Router).

1. In Cloudflare: **Zero Trust > Networks > Tunnels > Create a tunnel**, Typ *Cloudflared*, Name z. B. `hcu-katrin`.
2. Das angezeigte **Token** kopieren (die lange Zeichenkette nach `--token`). Die Installationsbefehle dort brauchst du nicht.
3. Unter **Public Hostname** z. B. `hcu.<deine-domain>` anlegen, Dienst `HTTP`, URL `localhost:8420`.
4. In HCUweb in den Plugin-Einstellungen das Token in **Cloudflare-Tunnel-Token** einfügen und als **Öffentliche Adresse** `https://hcu.<deine-domain>` eintragen. Der **Tunnel-Status** zeigt dann „verbunden“.

### 5. Claude verbinden
1. In Claude unter **Einstellungen > Connectors > Benutzerdefinierten Connector hinzufügen** die Adresse `https://hcu.<deine-domain>/mcp` eintragen.
2. Beim Verbinden öffnet sich die Anmeldeseite der HCU: **Anmelde-PIN** aus HCUweb eingeben und dem Zugang einen Namen geben.
3. Fertig. Claude meldet sich danach selbst weiter an.

### Zugänge und Sicherheit
- Jedes Gerät und jede Anwendung hat einen eigenen Zugang (in HCUweb unter „Angemeldete Zugänge“).
- „Neue PIN erzeugen und alle abmelden“ sperrt alle Zugänge auf einmal.
- Nach 5 falschen PINs ist die Anmeldung 15 Minuten gesperrt.
- Eine spätere iOS-App nutzt dieselbe Anmeldung und speichert ihren Zugang im Schlüsselbund, freigegeben per Face ID.

## Konfiguration (Umgebungsvariablen)

| Variable | Standard | Bedeutung |
| --- | --- | --- |
| `HCU_HOST` / `HCU_URL` | auf der HCU automatisch | Adresse der HCU, z. B. `hcu1-ABCD.local` |
| `HCU_TOKEN` / `HCU_TOKEN_FILE` | auf der HCU `/TOKEN` | Connect-API-Token |
| `HCU_PLUGIN_ID` | `io.github.marvmrz.hcu-mcp` | Plugin-ID (muss zum Token passen) |
| `MCP_TRANSPORT` | `http` auf der HCU, sonst `stdio` | Art der MCP-Verbindung |
| `MCP_PORT` | `8420` | HTTP-Port |
| `MCP_SECRET` | wird erzeugt (`/data/settings.json`) | Schlüssel fürs Heimnetz |
| `MCP_PIN` | wird erzeugt | Anmelde-PIN für OAuth |
| `CLOUDFLARE_TUNNEL_TOKEN` | leer | alternativ zur Eingabe in HCUweb |
| `PUBLIC_URL` | aus Headern | öffentliche Adresse, z. B. `https://hcu.example.de` |
| `DATA_DIR` | `/data` auf der HCU, sonst `./data` | Speicherort für Einstellungen und Anmeldungen |
| `HCU_ALLOW_SECURITY` | `false` | Alarm, Schlösser, Garagentor über `hcu_request` erlauben |

## Entwicklung

```sh
npm ci
npm test        # Tests gegen eine simulierte HCU
npm run build
```
