# Plugin-Image für die Homematic IP HCU (ARM64), siehe Connect API Doku Kapitel 4.
# Bauen und packen: ./scripts/build-plugin.sh

# 1) Bauen auf der Plattform des Rechners (reines JavaScript, keine nativen Module)
FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /app
COPY package*.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build && npm prune --omit=dev

# 2) cloudflared (ARM64) für den Fernzugriff, Version und Prüfsumme fest
FROM --platform=$BUILDPLATFORM alpine:3 AS cloudflared
ARG CLOUDFLARED_VERSION=2026.12.1
ARG CLOUDFLARED_SHA256=b577984c074b37547753266775915340caf31b43893d26f62093bec172b89ae9
RUN wget -q -O /cloudflared "https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-arm64" \
 && echo "${CLOUDFLARED_SHA256}  /cloudflared" | sha256sum -c - \
 && chmod +x /cloudflared

# 3) Laufzeit-Image für die HCU
FROM --platform=linux/arm64 node:22-alpine
WORKDIR /app
COPY --from=cloudflared /cloudflared /usr/local/bin/cloudflared
ENV NODE_ENV=production MCP_TRANSPORT=http MCP_PORT=8420
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
EXPOSE 8420
ENTRYPOINT ["node", "dist/loader.js"]

LABEL de.eq3.hmip.plugin.metadata=\
'{\
  "pluginId": "io.github.marvmrz.hcu-mcp",\
  "issuer": "marvmrz",\
  "version": "0.5.0",\
  "hcuMinVersion": "1.4.7",\
  "scope": "CLOUD",\
  "friendlyName": { "de": "Claude MCP (Heizung)", "en": "Claude MCP (heating)" },\
  "description": {\
    "de": "Stellt die Heizung und weitere Funktionen der HCU als MCP-Server für Claude bereit (Port 8420), optional mit Cloudflare-Tunnel.",\
    "en": "Exposes heating and other HCU functions as an MCP server for Claude (port 8420)."\
  },\
  "changelog": "0.5.0\n- Updates kommen automatisch von GitHub (Lese-Token in den Einstellungen), kein Hochladen mehr nötig\n0.4.0\n- KI-Manager: Claude passt den Heizplan selbst an (API-Schlüssel in den Plugin-Einstellungen)\n- Verlauf der Raumtemperaturen (7 Tage)\n0.3.1\n- Heizplan: Profilsprung der HCU nach Rückkehr in Automatik wird korrigiert, Handänderungen gelten höchstens 4 Stunden\n0.3.0\n- Eigener Heizplan im Server (Zeiträume pro Raum, Werktag/Wochenende, Vorlauf für Fußbodenheizung)\n- Thermostate ohne Heizungsgruppe lesbar, CO₂ in der Übersicht\n0.2.3\n- Anmeldung: Weiterleitung zu Claude nach PIN-Eingabe repariert\n0.2.2\n- Tunnel-Token darf als ganze Befehlszeile eingefügt werden\n- Relais-Thermostate (WGT + MMR) in der Übersicht\n0.2.0\n- Fernzugriff über Cloudflare-Tunnel\n- Anmeldung per PIN (OAuth) mit eigenem Zugang pro Gerät\n0.1.0\n- Erste Version: Heizungswerkzeuge",\
  "logsEnabled": true\
}'
