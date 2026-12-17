import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Updater } from "../src/update/updater.js";
import { appFile, compareVersions, pickApp, sha256 } from "../src/update/common.js";

const APP = "console.log('neue App')";

function fakeGitHub(opts: { version: string; minImage?: string; sha?: string; status?: number }) {
  const calls: Array<{ url: string; auth?: string }> = [];
  const manifest = { version: opts.version, sha256: opts.sha ?? sha256(APP), minImage: opts.minImage ?? "0.5.0" };
  const fetchImpl = (async (url: string, init: any) => {
    calls.push({ url, auth: init?.headers?.Authorization });
    if (opts.status) return new Response("nope", { status: opts.status });
    if (url.includes("/releases?")) {
      return Response.json([
        { tag_name: "v0.2.0", draft: false, prerelease: false, assets: [] },
        { tag_name: "app-v0.5.0", draft: false, prerelease: false, assets: [] },
        {
          tag_name: `app-v${opts.version}`,
          draft: false,
          prerelease: false,
          assets: [
            { name: "manifest.json", url: "https://api/asset/1", size: 1 },
            { name: "app.mjs", url: "https://api/asset/2", size: 1 },
          ],
        },
      ]);
    }
    if (url.endsWith("/1")) return Response.json(manifest);
    if (url.endsWith("/2")) return new Response(APP);
    return new Response("?", { status: 500 });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function setup(gh: ReturnType<typeof fakeGitHub>, token = "github_pat_x") {
  const dataDir = mkdtempSync(join(tmpdir(), "upd-"));
  const exits: number[] = [];
  const u = new Updater({
    dataDir,
    currentVersion: "0.5.0",
    imageVersion: "0.5.0",
    getToken: () => token,
    isEnabled: () => true,
    canRestart: true,
    fetchImpl: gh.fetchImpl,
    exit: (c) => exits.push(c),
    log: () => {},
  });
  return { u, dataDir, exits };
}

describe("Versionen", () => {
  it("vergleicht numerisch", () => {
    expect(compareVersions("0.5.10", "0.5.9")).toBe(1);
    expect(compareVersions("0.5.0", "0.5")).toBe(0);
    expect(compareVersions("0.4.9", "0.5.0")).toBe(-1);
  });
});

describe("Updater", () => {
  it("installiert eine neuere Version und meldet den Neustart", async () => {
    const gh = fakeGitHub({ version: "0.5.1" });
    const { u, dataDir } = setup(gh);
    expect(await u.check(false)).toMatch(/0.5.1 verfügbar/);
    const r = await u.check(true);
    expect(r).toMatch(/0.5.1 installiert, Neustart/);
    expect(readFileSync(appFile(dataDir, "0.5.1"), "utf8")).toBe(APP);
    expect(pickApp(dataDir, "0.5.0")?.version).toBe("0.5.1");
    expect(pickApp(dataDir, "0.5.1")).toBeNull();
    expect(gh.calls[0].auth).toBe("Bearer github_pat_x");
  });

  it("verwirft falsche Prüfsumme", async () => {
    const { u, dataDir } = setup(fakeGitHub({ version: "0.5.1", sha: "0000" }));
    expect(await u.check(true)).toMatch(/Prüfsumme/);
    expect(existsSync(appFile(dataDir, "0.5.1"))).toBe(false);
  });

  it("verlangt ein neueres Image, wenn nötig", async () => {
    const { u } = setup(fakeGitHub({ version: "0.6.0", minImage: "0.6.0" }));
    expect(await u.check(true)).toMatch(/neueres Plugin/);
  });

  it("meldet fehlenden Token verständlich", async () => {
    const { u } = setup(fakeGitHub({ version: "0.5.1", status: 404 }), "");
    expect(await u.check(true)).toMatch(/Kein GitHub-Lese-Token/);
  });

  it("bleibt still, wenn nichts Neues da ist", async () => {
    const { u } = setup(fakeGitHub({ version: "0.4.9" }));
    expect(await u.check(true)).toMatch(/Aktuell \(0.5.0\)/);
  });
});
