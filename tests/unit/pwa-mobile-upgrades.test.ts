import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { GET as versionGet } from "../../src/app/api/version/route";

test("GET /api/version returns build version with strict no-store Cache-Control", async () => {
  const res = versionGet();
  assert.equal(res.status, 200);
  const cc = res.headers.get("cache-control") || "";
  assert.ok(cc.includes("no-store"), `Expected no-store Cache-Control, got: ${cc}`);
  const body = (await res.json()) as { version?: string };
  assert.equal(typeof body.version, "string");
  assert.ok((body.version || "").length > 0);
});

test("PWA assets & manifest satisfy standalone Android/iOS install requirements", () => {
  const publicDir = path.join(process.cwd(), "public");
  const manifest = JSON.parse(
    fs.readFileSync(path.join(publicDir, "manifest.json"), "utf8")
  ) as {
    display: string;
    start_url: string;
    scope: string;
    theme_color: string;
    background_color: string;
    icons: Array<{ src: string; sizes: string; purpose?: string }>;
  };

  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.start_url, "/");
  assert.equal(manifest.scope, "/");
  assert.equal(manifest.theme_color, "#F7F2EA");
  assert.equal(manifest.background_color, "#F7F2EA");
  assert.ok(manifest.icons.some((i) => i.sizes === "192x192" && i.purpose === "any"));
  assert.ok(manifest.icons.some((i) => i.sizes === "192x192" && i.purpose === "maskable"));
  assert.ok(manifest.icons.some((i) => i.sizes === "512x512" && i.purpose === "any"));
  assert.ok(manifest.icons.some((i) => i.sizes === "512x512" && i.purpose === "maskable"));

  for (const icon of manifest.icons) {
    const cleanSrc = icon.src.split("?")[0].replace(/^\//, "");
    const diskPath = path.join(publicDir, cleanSrc);
    assert.ok(fs.existsSync(diskPath), `Manifest icon missing on disk: ${diskPath}`);
  }

  // Offline fallback page & SW exist
  assert.ok(fs.existsSync(path.join(publicDir, "offline.html")));
  const swSource = fs.readFileSync(path.join(publicDir, "sw.js"), "utf8");
  assert.ok(swSource.includes("skipWaiting"));
  assert.ok(swSource.includes("clients.claim"));
  assert.ok(swSource.includes('url.pathname.startsWith("/api/")'));
  assert.ok(swSource.includes("/offline.html"));
});
