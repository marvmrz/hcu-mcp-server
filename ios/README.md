# Heizung – iOS-App

SwiftUI-App für die Heizung über den HCU-Server (`/api/v1`). Jedes iPhone bekommt
einen eigenen Zugang (Anmeldung mit der PIN aus HCUweb), die App öffnet sich nur
mit Face ID. Ohne Server lässt sie sich im Demo-Modus ansehen.

## Aufs iPhone bringen (Mac mit Xcode 16 oder neuer)

1. Repo klonen, `ios/Heizung.xcodeproj` in Xcode öffnen.
2. Links das Projekt „Heizung“ anklicken → Target „Heizung“ → *Signing & Capabilities*
   → bei *Team* die eigene Apple-ID wählen (Xcode → Settings → Accounts, falls noch keine da ist).
   Wenn Xcode meckert, dass die Bundle ID vergeben ist: hinten etwas anhängen, z. B. `dev.marvinmerz.heizung.mm`.
3. iPhone per Kabel anschließen, oben als Ziel auswählen, ▶ drücken.
4. Auf dem iPhone beim ersten Mal: *Einstellungen → Allgemein → VPN & Geräteverwaltung*
   → Entwickler-App vertrauen. Ab iOS 16 zusätzlich *Datenschutz & Sicherheit → Entwicklermodus* an.

Mit kostenloser Apple-ID läuft die App 7 Tage, danach einfach in Xcode erneut ▶.
Mit dem Apple Developer Program (99 €/Jahr) geht es ein Jahr bzw. per TestFlight auch auf Katrins iPhone ohne Kabel.

## Aufbau

- `App/` Einstieg, Farben (`Theme`)
- `Model/` Datenmodelle der Server-API, `AppModel` (Anmeldung, Sperre, Zustand)
- `Services/` `LiveService` (HTTP), `DemoService` (Beispieldaten), OAuth mit PKCE, Schlüsselbund
- `Views/` Zuhause, Raum, Modi, Anwesenheit, KI, Chat
- `Presence/` Geofencing: kleiner Kreis (150 m) = zu Hause/unterwegs, großer Kreis (Vorheiz-Entfernung) = Heimweg

Neue Gerätearten (Licht, Rollläden, Klima) kommen als weiterer `Category`-Fall und
als eigener Abschnitt in `RoomView` dazu.

Die Xcode-Projektdatei nutzt Ordner-Synchronisation: neue Swift-Dateien unter
`Heizung/` werden automatisch mitgebaut. Die GitHub-Action `iOS` baut bei jeder
Änderung unter `ios/` für den Simulator.
