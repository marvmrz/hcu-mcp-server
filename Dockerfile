# Plugin-Image für die Homematic IP HCU (ARM64), siehe Connect API Doku Kapitel 4.
# Bauen und packen: ./scripts/build-plugin.sh

# 1) Bauen auf der Plattform des Rechners (reines JavaScript, keine nativen Module)
FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /app
COPY package*.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build && npm prune --omit=dev

# 2) Laufzeit-Image für die HCU
FROM --platform=linux/arm64 node:22-alpine
WORKDIR /app
ENV NODE_ENV=production MCP_TRANSPORT=http MCP_PORT=8420
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
EXPOSE 8420
ENTRYPOINT ["node", "dist/index.js"]

LABEL de.eq3.hmip.plugin.metadata=\
'{\
  "pluginId": "io.github.marvmrz.hcu-mcp",\
  "issuer": "marvmrz",\
  "version": "0.1.0",\
  "hcuMinVersion": "1.4.7",\
  "scope": "LOCAL",\
  "friendlyName": { "de": "Claude MCP (Heizung)", "en": "Claude MCP (heating)" },\
  "description": {\
    "de": "Stellt die Heizung und weitere Funktionen der HCU als MCP-Server für Claude bereit (Port 8420).",\
    "en": "Exposes heating and other HCU functions as an MCP server for Claude (port 8420)."\
  },\
  "changelog": "0.1.0\n- Erste Version: Heizungswerkzeuge, Geräteliste, Connect-API-Aufrufe",\
  "logsEnabled": true\
}'
