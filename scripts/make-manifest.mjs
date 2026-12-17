// Schreibt release/manifest.json zum App-Bundle (Version, Prüfsumme, Mindestversion des Plugin-Images).
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const app = readFileSync("release/app.mjs");
const manifest = {
  version: pkg.version,
  sha256: createHash("sha256").update(app).digest("hex"),
  minImage: pkg.hcuMinImage,
  builtAt: new Date().toISOString(),
  commit: process.env.GITHUB_SHA ?? null,
};
writeFileSync("release/manifest.json", JSON.stringify(manifest, null, 2));
console.log(`App ${manifest.version}: ${(app.length / 1024).toFixed(0)} KB, sha256 ${manifest.sha256}`);
