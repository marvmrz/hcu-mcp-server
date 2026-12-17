#!/usr/bin/env node
/**
 * Startprogramm im Plugin-Image. Startet die App als Kindprozess:
 * die nachgeladene Version aus /data/app, wenn vorhanden und gültig, sonst die eingebaute.
 * Startet nach einem Update neu und fällt nach wiederholten Abstürzen auf die eingebaute Version zurück.
 * So muss nur bei Änderungen am Image (Node, cloudflared, Loader) ein Plugin hochgeladen werden.
 */
import { fork, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultDataDir } from "./store.js";
import { RESTART_CODE, appDir, pickApp, readBad } from "./update/common.js";

const here = dirname(fileURLToPath(import.meta.url));
const imageVersion: string = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")).version;
const dataDir = defaultDataDir(existsSync("/TOKEN"));
const builtin = join(here, "index.js");

let child: ChildProcess | null = null;
let stopping = false;
let crashes = 0;

const log = (m: string) => console.error(`[loader] ${m}`);

function markBad(version: string): void {
  const bad = [...new Set([...readBad(dataDir), version])];
  mkdirSync(appDir(dataDir), { recursive: true });
  writeFileSync(join(appDir(dataDir), "bad.json"), JSON.stringify(bad));
  log(`Version ${version} stürzt wiederholt ab, zurück zur eingebauten ${imageVersion}.`);
}

function start(): void {
  const app = pickApp(dataDir, imageVersion);
  const file = app?.file ?? builtin;
  const version = app?.version ?? imageVersion;
  log(`starte App ${version}${app ? " (nachgeladen)" : " (eingebaut)"}`);
  const startedAt = Date.now();
  child = fork(file, process.argv.slice(2), {
    env: { ...process.env, HCU_LOADER: "1", HCU_IMAGE_VERSION: imageVersion },
  });
  child.on("exit", (code, signal) => {
    child = null;
    if (stopping) process.exit(0);
    if (code === RESTART_CODE) {
      crashes = 0;
      log("Neustart für Update");
      return start();
    }
    const quick = Date.now() - startedAt < 120_000;
    crashes = quick ? crashes + 1 : 1;
    log(`App beendet (Code ${code ?? signal}), Neustart in 5 s`);
    if (app && quick && crashes >= 3) {
      markBad(app.version);
      crashes = 0;
    }
    setTimeout(start, 5000);
  });
}

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    stopping = true;
    if (child) child.kill(sig);
    else process.exit(0);
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}

start();
