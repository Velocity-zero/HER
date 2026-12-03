import { test, expect, type Page } from "@playwright/test";

/**
 * Mobile & PWA E2E Verification Suite
 * Runs across Desktop Chromium, Android (Pixel 7), and iOS (iPhone 14 WebKit)
 * against the compiled Next.js production build.
 */

async function setupMobileMocks(page: Page) {
  await page.addInitScript(() => {
    const stoppedTracks: string[] = [];
    (window as unknown as { __herStoppedTracks: string[] }).__herStoppedTracks = stoppedTracks;

    const fakeMediaDevices = {
      getUserMedia: async () => {
        const track = {
          kind: "audio",
          readyState: "live",
          stop() {
            this.readyState = "ended";
            stoppedTracks.push("stopped");
          },
        };
        return {
          getTracks: () => [track],
          getAudioTracks: () => [track],
        } as unknown as MediaStream;
      },
    };

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: fakeMediaDevices,
    });

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (AudioCtx?.prototype) {
      const origCreate = AudioCtx.prototype.createMediaStreamSource;
      AudioCtx.prototype.createMediaStreamSource = function (...args: unknown[]) {
        try {
          return origCreate.apply(this, args as [MediaStream]);
        } catch {
          return this.createGain() as unknown as MediaStreamAudioSourceNode;
        }
      };
    }
  });

  await page.route("https://*.supabase.co/**", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([]) })
  );
  await page.route(/\/api\/chat\/react(\?|$)/, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ emoji: null }) })
  );
  await page.route(/\/api\/imagine\/auto(\?|$)/, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ generated: false }) })
  );
  await page.route(/\/api\/memory(\/|\?|$)/, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ memoryContext: null }) })
  );
  await page.route(/\/api\/interaction(\/|\?|$)/, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ interactionContext: null }) })
  );
  await page.route(/\/api\/tts(\?|$)/, (route) => {
    if (route.request().method() === "GET") {
      return route.fulfill({ status: 204, body: "" });
    }
    return route.fulfill({
      status: 200,
      contentType: "audio/mpeg",
      headers: { "X-TTS-Engine": "edge-neural-v2" },
      body: Buffer.alloc(0),
    });
  });
}

async function gotoReady(page: Page) {
  await page.goto("/", { waitUntil: "networkidle" });
  await expect(page.locator("header").getByRole("button", { name: "Sign in" })).toBeVisible();
}

test.describe("HER Mobile PWA & Cross-Platform Ergonomics", () => {
  test("1. Direct launch (zero saysomething screen), PWA metadata, icons, and zero-reinstall OTA headers", async ({
    page,
    request,
  }) => {
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const failedAssets: string[] = [];

    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("response", (res) => {
      const url = res.url();
      if (
        res.status() >= 400 &&
        !url.includes("/api/cron/") &&
        !url.includes("supabase.co")
      ) {
        failedAssets.push(`${res.status()} ${url}`);
      }
    });

    await setupMobileMocks(page);

    // Legacy /chat redirects cleanly to / while preserving deep-link query params
    await page.goto("/chat?c=notif-42", { waitUntil: "networkidle" });
    expect(new URL(page.url()).pathname).toBe("/");
    expect(new URL(page.url()).searchParams.get("c")).toBe("notif-42");

    await gotoReady(page);

    // Zero sign of old "say something" landing screen
    await expect(page.getByRole("link", { name: /say something/i })).toHaveCount(0);
    await expect(page.getByText("say something", { exact: false })).toHaveCount(0);

    // Primary chat UI is immediately visible above the fold
    await expect(page.locator("header").getByText("Satya")).toBeVisible();
    const composer = page.getByPlaceholder("talk to me…");
    await expect(composer).toBeVisible();
    const composerBox = await composer.boundingBox();
    const viewport = page.viewportSize()!;
    expect(composerBox).not.toBeNull();
    expect(composerBox!.y + composerBox!.height).toBeLessThanOrEqual(viewport.height + 2);

    // Verify essential Android & iOS PWA tags in DOM <head>
    const meta = await page.evaluate(() => {
      const getMeta = (name: string) =>
        document.querySelector(`meta[name="${name}"]`)?.getAttribute("content") ?? null;
      const manifestHref =
        document.querySelector('link[rel="manifest"]')?.getAttribute("href") ?? null;
      const appleIconHref =
        document.querySelector('link[rel="apple-touch-icon"]')?.getAttribute("href") ?? null;
      return {
        viewport: getMeta("viewport"),
        themeColor: getMeta("theme-color"),
        appleCapable: getMeta("apple-mobile-web-app-capable"),
        mobileCapable: getMeta("mobile-web-app-capable"),
        appleTitle: getMeta("apple-mobile-web-app-title"),
        appleStatusBar: getMeta("apple-mobile-web-app-status-bar-style"),
        manifestHref,
        appleIconHref,
      };
    });

    expect(meta.viewport).toContain("viewport-fit=cover");
    expect(meta.themeColor).toBe("#F7F2EA");
    expect(meta.appleCapable).toBe("yes");
    expect(meta.mobileCapable).toBe("yes");
    expect(meta.appleTitle).toBe("Satya");
    expect(meta.appleStatusBar).toBeTruthy();
    expect(meta.manifestHref).toBe("/manifest.json");
    expect(meta.appleIconHref).toContain("apple-touch-icon.png");

    // Verify manifest & every declared icon + offline page + version endpoint + OTA no-cache headers
    const rootRes = await request.get("/");
    expect(rootRes.status()).toBe(200);
    expect(rootRes.headers()["cache-control"]).toContain("no-cache");

    const manifestRes = await request.get("/manifest.json");
    expect(manifestRes.status()).toBe(200);
    expect(manifestRes.headers()["cache-control"]).toContain("no-cache");
    const manifest = await manifestRes.json();
    expect(manifest.display).toBe("standalone");
    expect(manifest.start_url).toBe("/");
    expect(manifest.theme_color).toBe("#F7F2EA");
    expect(manifest.background_color).toBe("#F7F2EA");

    const icons = manifest.icons as Array<{ src: string; sizes: string; purpose?: string }>;
    expect(icons.some((i) => i.sizes === "192x192")).toBe(true);
    expect(icons.some((i) => i.sizes === "512x512")).toBe(true);
    expect(icons.some((i) => i.purpose === "maskable")).toBe(true);

    for (const icon of icons) {
      const res = await request.get(icon.src);
      expect(res.status(), `Icon ${icon.src} must return 200`).toBe(200);
    }

    const offlineRes = await request.get("/offline.html");
    expect(offlineRes.status()).toBe(200);
    expect(offlineRes.headers()["cache-control"]).toContain("no-cache");

    const versionRes = await request.get("/api/version");
    expect(versionRes.status()).toBe(200);
    expect(versionRes.headers()["cache-control"]).toContain("no-store");
    const versionJson = (await versionRes.json()) as { version?: string };
    expect(typeof versionJson.version).toBe("string");
    expect((versionJson.version || "").length).toBeGreaterThan(0);

    const swRes = await request.get("/sw.js");
    expect(swRes.status()).toBe(200);
    expect(swRes.headers()["cache-control"]).toContain("no-cache");
    expect(swRes.headers()["service-worker-allowed"]).toBe("/");

    // Verify live Service Worker registers and activates cleanly in browser
    const swStatus = await page.evaluate(async () => {
      if (!("serviceWorker" in navigator)) return { supported: false, state: null, scope: null };
      const reg = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000)),
      ]);
      return {
        supported: true,
        state: reg?.active?.state ?? null,
        scope: reg?.scope ?? null,
      };
    });
    expect(swStatus.supported).toBe(true);
    expect(swStatus.state).toBe("activated");
    expect(swStatus.scope).toMatch(/\/$/);

    expect(failedAssets).toEqual([]);
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});

test.describe("HER Mobile Ergonomics, Calls & Offline UX (Deterministic API Mocks)", () => {
  // Isolate Playwright route mocks from Service Worker fetch routing in WebKit
  test.use({ serviceWorkers: "block" });

  test("2. Responsive ergonomics, >=44px touch targets, anti-zoom inputs, and touch-native chat flow", async ({
    page,
    isMobile,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await setupMobileMocks(page);
    await page.route(/\/api\/chat(\?|$)/, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "text/plain; charset=utf-8",
        body: "got your message loud and clear on mobile.",
      });
    });

    await gotoReady(page);

    // Zero horizontal overflow
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    );
    expect(overflow).toBeLessThanOrEqual(1);

    // Primary thumb-zone & header tap targets meet >= 44px minimum height
    const attachBox = await page.getByRole("button", { name: "Attach photo" }).boundingBox();
    const micBox = await page.getByRole("button", { name: "Record voice note" }).boundingBox();
    const callBox = await page.locator("header").getByRole("button", { name: /call satya/i }).boundingBox();
    const signInBox = await page.locator("header").getByRole("button", { name: "Sign in" }).boundingBox();

    expect(attachBox!.width).toBeGreaterThanOrEqual(44);
    expect(attachBox!.height).toBeGreaterThanOrEqual(44);
    expect(micBox!.width).toBeGreaterThanOrEqual(44);
    expect(micBox!.height).toBeGreaterThanOrEqual(44);
    expect(callBox!.width).toBeGreaterThanOrEqual(44);
    expect(callBox!.height).toBeGreaterThanOrEqual(44);
    expect(signInBox!.height).toBeGreaterThanOrEqual(44);

    // On mobile viewports, composer font-size must be >= 16px to prevent iOS Safari auto-zoom
    const composer = page.getByPlaceholder("talk to me…");
    if (isMobile) {
      const fontSize = await composer.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
      expect(fontSize).toBeGreaterThanOrEqual(16);
    }

    // Send a message by tapping the Send button (works identically on touch + desktop)
    await composer.fill("testing mobile pwa chat");
    const sendBtn = page.getByRole("button", { name: "Send message" });
    await expect(sendBtn).toBeVisible();
    const sendBox = await sendBtn.boundingBox();
    expect(sendBox!.width).toBeGreaterThanOrEqual(44);
    expect(sendBox!.height).toBeGreaterThanOrEqual(44);
    await sendBtn.click();

    await expect(page.getByText("testing mobile pwa chat")).toBeVisible();
    await expect(page.getByText("got your message loud and clear on mobile.")).toBeVisible();

    // One-tap Listen button is accessible on Satya's message even on mobile
    const assistantRow = page
      .locator('[id^="msg-"]')
      .filter({ hasText: "got your message loud and clear on mobile." });
    await expect(assistantRow.getByRole("button", { name: "Listen to this message" })).toBeVisible();

    // Persists across reload
    await page.reload({ waitUntil: "networkidle" });
    await expect(page.getByText("testing mobile pwa chat")).toBeVisible();
    await expect(page.getByText("got your message loud and clear on mobile.")).toBeVisible();

    expect(pageErrors).toEqual([]);
  });

  test("3. Phone Call Mode theme-color sync, compact viewport fit, and clean mic teardown", async ({
    page,
    isMobile,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    if (isMobile) {
      // Stress-test compact phone height (iPhone SE 375x667) to guarantee zero clipping
      await page.setViewportSize({ width: 375, height: 667 });
    }

    await setupMobileMocks(page);
    await gotoReady(page);

    await page.locator("header").getByRole("button", { name: /call satya/i }).click();
    const dialog = page.getByRole("dialog", { name: "Satya" });
    await expect(dialog).toBeVisible();

    // Theme-color meta switches dynamically to nocturnal call backdrop
    await expect
      .poll(() =>
        page.evaluate(() => document.querySelector('meta[name="theme-color"]')?.getAttribute("content"))
      )
      .toBe("#181311");

    // End Call button & AudioAura fit completely within viewport with zero clipping
    const viewport = page.viewportSize()!;
    const endBtn = dialog.getByRole("button", { name: "End call" });
    await expect(endBtn).toBeVisible();
    const endBox = await endBtn.boundingBox();
    expect(endBox).not.toBeNull();
    expect(endBox!.y + endBox!.height).toBeLessThanOrEqual(viewport.height);

    const auraBox = await dialog.locator("canvas").first().boundingBox();
    expect(auraBox).not.toBeNull();
    expect(auraBox!.x).toBeGreaterThanOrEqual(0);
    expect(auraBox!.x + auraBox!.width).toBeLessThanOrEqual(viewport.width + 1);

    // Ear-shield blackout switches theme-color to pure OLED black (#000000)
    await dialog.getByRole("button", { name: /ear shield/i }).click();
    await expect
      .poll(() =>
        page.evaluate(() => document.querySelector('meta[name="theme-color"]')?.getAttribute("content"))
      )
      .toBe("#000000");

    // Escape exits ear-shield cleanly back to call screen
    await page.keyboard.press("Escape");
    await expect
      .poll(() =>
        page.evaluate(() => document.querySelector('meta[name="theme-color"]')?.getAttribute("content"))
      )
      .toBe("#181311");

    // Minimize -> restores default cream theme-color while keeping call active
    await dialog.getByRole("button", { name: "Minimize call to chat" }).click();
    const miniBar = page.getByRole("region", { name: "Active call with Satya" });
    await expect(miniBar).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() => document.querySelector('meta[name="theme-color"]')?.getAttribute("content"))
      )
      .toBe("#F7F2EA");

    // End call from minimized pill stops mic tracks cleanly
    await miniBar.getByRole("button", { name: "End call" }).click();
    await expect(miniBar).toBeHidden();
    const stoppedCount = await page.evaluate(
      () => (window as unknown as { __herStoppedTracks: string[] }).__herStoppedTracks.length
    );
    expect(stoppedCount).toBeGreaterThan(0);
    expect(pageErrors).toEqual([]);
  });

  test("4. In-app offline/reconnected banner reacts smoothly to connectivity changes", async ({
    page,
    context,
  }) => {
    await setupMobileMocks(page);
    await gotoReady(page);

    // Go offline -> warm non-intrusive offline banner appears
    await context.setOffline(true);
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
    await expect(page.getByText(/you're offline/i)).toBeVisible();

    // Reconnect -> brief confirmation appears and offline notice clears
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.getByText(/you're offline/i)).toBeHidden();
    await expect(page.getByText(/back online/i)).toBeVisible();
  });
});
