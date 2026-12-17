#!/usr/bin/env sh
# Baut das ARM64-Plugin-Image und packt es als .tar.gz für den Upload in HCUweb.
# Voraussetzung: Docker mit buildx (Docker Desktop hat das dabei).
set -eu
cd "$(dirname "$0")/.."
VERSION=$(node -p "require('./package.json').version")
IMAGE="io.github.marvmrz/hcu-mcp:${VERSION}"
docker buildx build --platform linux/arm64 -t "$IMAGE" --load .
docker save "$IMAGE" | gzip > "hcu-mcp-${VERSION}.tar.gz"
echo "Fertig: hcu-mcp-${VERSION}.tar.gz  ->  in HCUweb unter Plugins hochladen"
