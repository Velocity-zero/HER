import { test, expect, type Page } from "@playwright/test";

// 1x1 transparent PNG data URL for image studio / attachment tests
const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";

/**
 * Install deterministic browser stubs for microphone, AudioContext, and
 * background non-critical API calls so E2E tests run cleanly without external
 * API keys or physical audio hardware.
 */
async function setupChatMocks(page: Page, options?: { denyMic?: boolean }) {
  await page.addInitScript((denyMic: boolean) => {
    const stoppedTracks: string[] = [];
    (window as unknown as { __herStoppedTracks: string[] }).__herStoppedTracks = stoppedTracks;

    const fakeMediaDevices = {
      getUserMedia: async () => {
        if (denyMic) {
          const err = new Error("Permission denied");
          err.name = "NotAllowedError";
          throw err;
        }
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

    // Stub AudioContext.createMediaStreamSource to accept our fake stream
    const OrigAudioCtx = window.AudioContext;
    if (OrigAudioCtx) {
      const origCreate = OrigAudioCtx.prototype.createMediaStreamSource;
      OrigAudioCtx.prototype.createMediaStreamSource = function (...args: unknown[]) {
        try {
          return origCreate.apply(this, args as [MediaStream]);
        } catch {
          return this.createGain() as unknown as MediaStreamAudioSourceNode;
        }
      };
    }
  }, !!options?.denyMic);

  // Isolate browser tests from external Supabase network calls (if .env.local is configured)
  await page.route("https://*.supabase.co/**", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([]) })
  );

  // Silence non-critical background endpoints unless overridden by a specific test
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
    return route.fulfill({ status: 200, contentType: "audio/mpeg", body: Buffer.alloc(0) });
  });
}

/** Navigate to / and wait for React client hydration + AuthProvider settle. */
async function gotoChatReady(page: Page) {
  await page.goto("/", { waitUntil: "networkidle" });
  // Header renders "Sign in" only after client hydration & AuthProvider loading=false
  await expect(page.locator("header").getByRole("button", { name: "Sign in" })).toBeVisible();
}

test.describe("Satyabhama (HER) End-to-End Application Suite", () => {
  test("1. Root '/' loads Satya chat directly, '/chat' redirects cleanly, and VAD assets stay lazy", async ({ page }) => {
    const pageErrors: string[] = [];
    const vadRequests: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("request", (req) => {
      if (req.url().includes("/vad/")) vadRequests.push(req.url());
    });

    await setupChatMocks(page);

    // Legacy /chat?c=demo123 redirects cleanly to /?c=demo123
    await page.goto("/chat?c=demo123", { waitUntil: "networkidle" });
    expect(new URL(page.url()).pathname).toBe("/");
    expect(new URL(page.url()).searchParams.get("c")).toBe("demo123");

    // Root / loads Chat directly with minimal EmptyState (no landing page, no ModeSelector, no starter chips, no ImageStudio)
    await gotoChatReady(page);
    await expect(page.locator("header").getByText("Satya")).toBeVisible();
    await expect(page.getByPlaceholder("talk to me…")).toBeVisible();
    // Single call entry point (header only)
    await expect(page.getByRole("button", { name: /call satya/i })).toHaveCount(1);
    // Clean EmptyState: zero message bubbles, zero starter chips, zero ModeSelector pills, zero ImageStudio button
    await expect(page.locator('[id^="msg-"]')).toHaveCount(0);
    await expect(page.locator('[aria-label^="Start conversation:"]')).toHaveCount(0);
    await expect(page.getByRole("button", { name: "playful", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Open image studio" })).toHaveCount(0);
    // Silero VAD WASM/ONNX must NOT load until Phone Call Mode opens
    expect(vadRequests).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test("2. Natural in-chat image generation is non-blocking and shows clean Save-only image UI", async ({ page }) => {
    await setupChatMocks(page);

    await page.route(/\/api\/imagine(\?|$)/, async (route) => {
      await new Promise((r) => setTimeout(r, 1200));
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          image: TINY_PNG_DATA_URL,
          revisedPrompt: "Warm golden hour sunset over quiet ocean waves",
        }),
      });
    });

    await page.route(/\/api\/chat(\?|$)/, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "text/plain; charset=utf-8",
        body: "still talking to you while that renders!",
      });
    });

    await gotoChatReady(page);
    const composer = page.getByPlaceholder("talk to me…");
    await composer.fill("draw me a warm sunset over ocean waves");
    await composer.press("Enter");

    // Non-blocking generating placeholder appears while composer remains immediately usable
    await expect(page.getByRole("status", { name: "Generating image" })).toBeVisible();
    await composer.fill("hey are you still here?");
    await composer.press("Enter");
    await expect(page.getByText("still talking to you while that renders!")).toBeVisible();

    // Generated image lands with clean Save-only UI (no Edit / Copy / Reuse clutter)
    await expect(page.getByAltText("Generated image")).toBeVisible({ timeout: 5000 });
    await expect(page.getByRole("button", { name: "Save image" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Edit this image" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Copy image prompt" })).toHaveCount(0);
  });

  test("3. Streaming short & normal chat replies render immediately and persist across reload", async ({ page }) => {
    await setupChatMocks(page);

    // Mock a short reply (<= 40 chars) to verify P0 fix: never trapped inside thinking spinner
    await page.route(/\/api\/chat(\?|$)/, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "text/plain; charset=utf-8",
        body: "hey, i'm right here 😊",
      });
    });

    await gotoChatReady(page);
    const composer = page.getByPlaceholder("talk to me…");
    await composer.fill("are you there?");
    await composer.press("Enter");

    await expect(page.getByText("are you there?")).toBeVisible();
    await expect(page.getByText("hey, i'm right here 😊")).toBeVisible();

    // Reload and verify localStorage session persistence
    await page.reload({ waitUntil: "networkidle" });
    await expect(page.getByText("are you there?")).toBeVisible();
    await expect(page.getByText("hey, i'm right here 😊")).toBeVisible();
  });

  test("4. Pre-chunk stream error surfaces retry UI and retry does NOT duplicate user messages", async ({ page }) => {
    await setupChatMocks(page);

    let attempts = 0;
    await page.route(/\/api\/chat(\?|$)/, async (route) => {
      attempts++;
      if (attempts === 1) {
        await route.fulfill({
          status: 502,
          contentType: "text/plain; charset=utf-8",
          body: "wait something broke on my end — try that again?",
        });
      } else {
        await route.fulfill({
          status: 200,
          contentType: "text/plain; charset=utf-8",
          body: "back now, tell me everything.",
        });
      }
    });

    await gotoChatReady(page);
    const composer = page.getByPlaceholder("talk to me…");
    await composer.fill("testing retry flow");
    await composer.press("Enter");

    // Error toast and retry button appear; error text is NOT rendered as a normal assistant bubble
    await expect(page.getByRole("button", { name: "Dismiss error" })).toContainText("try that again");
    const retryBtn = page.getByRole("button", { name: "Retry sending message" });
    await expect(retryBtn).toBeVisible();

    // Click Retry -> succeeds without duplicating the user bubble
    await retryBtn.click();
    await expect(page.getByText("back now, tell me everything.")).toBeVisible();
    await expect(page.getByText("testing retry flow")).toHaveCount(1);
    expect(attempts).toBe(2);
  });

  test("5. Message hover reply, emoji reactions, inline edit, and soft-delete work end-to-end", async ({ page }) => {
    await setupChatMocks(page);
    await page.route(/\/api\/chat(\?|$)/, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "text/plain; charset=utf-8",
        body: "that actually sounds really peaceful.",
      });
    });

    await gotoChatReady(page);
    const composer = page.getByPlaceholder("talk to me…");
    await composer.fill("going for a late night walk");
    await composer.press("Enter");

    const herMsg = page.getByText("that actually sounds really peaceful.");
    await expect(herMsg).toBeVisible();

    // Hover HER's message -> P0 fix verifies BOTH emoji tray AND reply button appear simultaneously
    const herRow = page.locator('[id^="msg-"]').filter({ hasText: "that actually sounds really peaceful." });
    await herRow.hover();
    await expect(herRow.getByRole("button", { name: "Reply to this message" })).toBeVisible();
    await expect(herRow.getByRole("button", { name: "React with ❤️" })).toBeVisible();

    // React with ❤️
    await herRow.getByRole("button", { name: "React with ❤️" }).click();
    await expect(herRow.getByRole("button", { name: "❤️" })).toBeVisible();

    // Hover again and click Reply -> quote bar opens above composer
    await herRow.hover();
    await herRow.getByRole("button", { name: "Reply to this message" }).click();
    await expect(page.getByText("replying to satya")).toBeVisible();

    // Send a quoted reply
    await composer.fill("yeah it really was");
    await composer.press("Enter");
    await expect(page.getByText("yeah it really was")).toBeVisible();

    // Hover first user message -> capture stable element ID so editing text doesn't invalidate locator
    const initialUserRow = page.locator('[id^="msg-"]').filter({ hasText: "going for a late night walk" });
    const userRowId = await initialUserRow.getAttribute("id");
    expect(userRowId).toBeTruthy();
    const userRow = page.locator(`[id="${userRowId}"]`);

    await userRow.hover();
    await userRow.getByRole("button", { name: "Edit message" }).click();
    const editBox = userRow.locator("textarea");
    await editBox.fill("going for a quiet midnight walk");
    await userRow.getByRole("button", { name: "save" }).click();
    await expect(userRow.getByText("going for a quiet midnight walk")).toBeVisible();
    await expect(userRow.getByText("edited")).toBeVisible();

    // Hover edited user message -> soft-delete it -> shows tombstone
    await page.mouse.move(0, 0);
    await userRow.hover();
    await userRow.getByRole("button", { name: "Delete message" }).click();
    await expect(userRow.getByText("message deleted")).toBeVisible();
  });

  test("6. Phone call modal warms TTS, toggles mute/captions, minimizes without dropping mic, and stops tracks on hangup", async ({ page }) => {
    await setupChatMocks(page);
    let warmupSeen = false;
    await page.route(/\/api\/tts(\?|$)/, (route) => {
      if (route.request().method() === "GET" && route.request().url().includes("warmup=1")) {
        warmupSeen = true;
        return route.fulfill({ status: 204, body: "" });
      }
      return route.fulfill({ status: 200, contentType: "audio/mpeg", body: Buffer.alloc(0) });
    });

    await gotoChatReady(page);

    // Open call from header
    await page.locator("header").getByRole("button", { name: /call satya/i }).click();

    // Accessible full-screen nocturnal call dialog with Satya identity + live timer
    const dialog = page.getByRole("dialog", { name: "Satya" });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute("aria-modal", "true");
    const hangupBtn = dialog.getByRole("button", { name: "End call" });
    await expect(hangupBtn).toBeVisible();
    await expect(dialog.getByText("00:00").or(dialog.getByText("00:01"))).toBeVisible({ timeout: 3000 });
    await expect.poll(() => warmupSeen, { timeout: 3000 }).toBe(true);

    // Ruthlessly minimal call UI: no voice picker or mode switcher bloat
    await expect(dialog.getByRole("button", { name: /^voice$/i })).toHaveCount(0);

    // Mute toggles aria-pressed and muted feedback cleanly
    const muteBtn = dialog.getByRole("button", { name: /^mute$/i });
    await expect(muteBtn).toHaveAttribute("aria-pressed", "false");
    await muteBtn.click();
    const unmuteBtn = dialog.getByRole("button", { name: /^unmute$/i });
    await expect(unmuteBtn).toBeVisible();
    await expect(unmuteBtn).toHaveAttribute("aria-pressed", "true");
    await unmuteBtn.click();
    await expect(muteBtn).toHaveAttribute("aria-pressed", "false");

    // Toggle captions off & on cleanly (aria-pressed updates, no empty void)
    const ccBtn = dialog.getByRole("button", { name: /captions/i });
    await expect(ccBtn).toHaveAttribute("aria-pressed", "true");
    await ccBtn.click();
    await expect(ccBtn).toHaveAttribute("aria-pressed", "false");
    await ccBtn.click();
    await expect(ccBtn).toHaveAttribute("aria-pressed", "true");

    // Minimize via top-left ChevronDown (or Escape) -> floating active-call pill over chat without stopping active mic
    const stoppedBeforeMinimize = await page.evaluate(
      () => (window as unknown as { __herStoppedTracks: string[] }).__herStoppedTracks.length
    );
    await dialog.getByRole("button", { name: "Minimize call to chat" }).click();
    const miniBar = page.getByRole("region", { name: "Active call with Satya" });
    await expect(miniBar).toBeVisible();
    await expect(dialog).toBeHidden();
    const stoppedWhileMinimized = await page.evaluate(
      () => (window as unknown as { __herStoppedTracks: string[] }).__herStoppedTracks.length
    );
    expect(stoppedWhileMinimized).toBe(stoppedBeforeMinimize);

    // Expand back to full-screen call
    await miniBar.getByRole("button", { name: "Return to phone call with Satya" }).click();
    await expect(dialog).toBeVisible();

    // End call -> modal closes and active mic track is stopped
    await hangupBtn.click();
    await expect(dialog).toBeHidden();

    const stoppedCount = await page.evaluate(
      () => (window as unknown as { __herStoppedTracks: string[] }).__herStoppedTracks.length
    );
    expect(stoppedCount).toBeGreaterThan(stoppedBeforeMinimize);
  });

  test("7. Phone call surfaces microphone denied notice when mic permission is blocked", async ({ page }) => {
    await setupChatMocks(page, { denyMic: true });
    await gotoChatReady(page);

    await page.locator("header").getByRole("button", { name: /call/i }).click();
    await expect(page.getByText("microphone blocked")).toBeVisible();
    // Escape minimizes without hanging up; End call closes cleanly
    await page.keyboard.press("Escape");
    const miniBar = page.getByRole("region", { name: "Active call with Satya" });
    await expect(miniBar).toBeVisible();
    await miniBar.getByRole("button", { name: "End call" }).click();
    await expect(miniBar).toBeHidden();
  });

  test("8. Auth modal and Start Over confirmation work cleanly", async ({ page }) => {
    await setupChatMocks(page);
    await page.route(/\/api\/chat(\?|$)/, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "text/plain; charset=utf-8",
        body: "hey there!",
      });
    });

    await gotoChatReady(page);

    // Sign-in modal opens and validates invalid email
    await page.locator("header").getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("dialog", { name: "Sign in" })).toBeVisible();
    await page.getByPlaceholder("your email").fill("not-an-email");
    await page.getByRole("button", { name: "send sign-in link" }).click();
    await expect(page.getByText("please enter a valid email")).toBeVisible();
    await page.getByRole("button", { name: "Close" }).click();
    await expect(page.getByRole("dialog", { name: "Sign in" })).toBeHidden();

    // Send a message, then clear with Start Over -> Sure?
    const composer = page.getByPlaceholder("talk to me…");
    await composer.fill("clear me soon");
    await composer.press("Enter");
    await expect(page.getByText("clear me soon")).toBeVisible();

    await page.getByRole("button", { name: /start over/i }).click();
    await page.getByRole("button", { name: /confirm clear conversation/i }).click();
    await expect(page.getByText("clear me soon")).toBeHidden();
  });

  test("9. PWA manifest, service worker, VAD assets, security headers, and live API contracts pass", async ({ request }) => {
    // Security headers on / (direct chat entry)
    const rootPageRes = await request.get("/");
    expect(rootPageRes.status()).toBe(200);
    expect(rootPageRes.headers()["x-content-type-options"]).toBe("nosniff");
    expect(rootPageRes.headers()["x-frame-options"]).toBe("DENY");
    expect(rootPageRes.headers()["content-security-policy"]).toContain("default-src 'self'");
    expect(rootPageRes.headers()["content-security-policy"]).toContain("'wasm-unsafe-eval'");

    // /chat cleanly redirects to /
    const legacyChatRes = await request.get("/chat", { maxRedirects: 0 });
    expect([307, 308]).toContain(legacyChatRes.status());
    expect(legacyChatRes.headers()["location"]).toBe("/");

    // Manifest & all icons return 200 and start_url is "/"
    const manifestRes = await request.get("/manifest.json");
    expect(manifestRes.status()).toBe(200);
    const manifest = await manifestRes.json();
    expect(manifest.short_name).toBe("Satya");
    expect(manifest.start_url).toBe("/");
    expect(manifest.theme_color).toBe("#F7F2EA");
    for (const icon of manifest.icons as { src: string }[]) {
      const iconRes = await request.get(icon.src);
      expect(iconRes.status(), `Icon ${icon.src} should return 200`).toBe(200);
    }

    // Service worker returns 200 with no-cache, valid badge icon, and root /?c= route
    const swRes = await request.get("/sw.js");
    expect(swRes.status()).toBe(200);
    expect(swRes.headers()["cache-control"]).toContain("no-cache");
    const swBody = await swRes.text();
    expect(swBody).not.toContain("icon-72x72.png");
    expect(swBody).toContain("her-${data.conversationId}");
    expect(swBody).toContain("/?c=");

    // Lazy-loaded Silero VAD + custom AudioWorklet fallback assets are served cleanly
    expect((await request.get("/vad/mic-worklet.js")).status()).toBe(200);
    expect((await request.get("/vad/silero_vad_v5.onnx")).status()).toBe(200);
    expect((await request.get("/vad/vad.worklet.bundle.min.js")).status()).toBe(200);

    // TTS connection pool warmup endpoint returns 204
    expect((await request.get("/api/tts?warmup=1")).status()).toBe(204);

    // Live API route validation checks
    const badChat = await request.post("/api/chat", { data: { messages: [] } });
    expect(badChat.status()).toBe(400);

    const badTts = await request.post("/api/tts", { data: { text: "" } });
    expect(badTts.status()).toBe(400);

    const emptyStt = await request.post("/api/stt", {
      headers: { "Content-Type": "audio/wav" },
      data: Buffer.alloc(10),
    });
    expect(emptyStt.status()).toBe(200);
    expect(await emptyStt.json()).toEqual({ transcript: "" });

    const badVision = await request.post("/api/vision", {
      data: { image: "invalid" },
    });
    expect(badVision.status()).toBe(400);

    // Cron endpoints reject unauthenticated requests when CRON_SECRET is set
    expect((await request.get("/api/cron/notify")).status()).toBe(401);
    expect((await request.get("/api/cron/nudge")).status()).toBe(401);
    expect((await request.get("/api/cron/integrity")).status()).toBe(401);
  });

  test("10. Markdown rendering (bold, italic, code, lists, safe links) and Stop Generating work cleanly", async ({ page }) => {
    await setupChatMocks(page);

    let callCount = 0;
    await page.route(/\/api\/chat(\?|$)/, async (route) => {
      callCount++;
      if (callCount === 1) {
        await route.fulfill({
          status: 200,
          contentType: "text/plain; charset=utf-8",
          body: [
            "Here is **bold**, *italic*, `code()`, [link](https://example.com), and [TODO] text.",
            "",
            "- first bullet",
            "- second bullet",
            "",
            "```js",
            "console.log('satya');",
            "```",
          ].join("\n"),
        });
      } else {
        // Hold second request briefly so user can test typing while generating + Stop button
        await new Promise((r) => setTimeout(r, 3500));
        await route.fulfill({
          status: 200,
          contentType: "text/plain; charset=utf-8",
          body: "late response",
        });
      }
    });

    await gotoChatReady(page);
    const composer = page.getByPlaceholder("talk to me…");
    await composer.fill("show me markdown");
    await composer.press("Enter");

    const assistantBubble = page.locator('[id^="msg-"]').filter({ hasText: "first bullet" });
    await expect(assistantBubble.locator("strong")).toHaveText("bold");
    await expect(assistantBubble.locator("em")).toHaveText("italic");
    await expect(assistantBubble.locator("code", { hasText: "code()" })).toBeVisible();
    await expect(assistantBubble.locator("pre code")).toContainText("console.log('satya');");
    await expect(assistantBubble.locator("ul li")).toHaveCount(2);
    await expect(assistantBubble.locator('a[href="https://example.com"]')).toHaveText("link");
    await expect(assistantBubble).toContainText("[TODO]");

    // Trigger second slow request -> composer stays editable & Stop generating button cancels it
    await composer.fill("slow question");
    await composer.press("Enter");

    const stopBtn = page.getByRole("button", { name: "Stop generating" });
    await expect(stopBtn).toBeVisible();

    // User can keep typing their next draft while Satya is generating
    const draftComposer = page.getByPlaceholder(/keep typing while satya replies/i);
    await expect(draftComposer).toBeEnabled();
    await draftComposer.fill("drafting next thought");
    await expect(draftComposer).toHaveValue("drafting next thought");

    // Click Stop generating -> cancels cleanly and reveals Send button for drafted text
    await stopBtn.click();
    await expect(stopBtn).toBeHidden();
    await expect(page.getByRole("button", { name: "Send message" })).toBeVisible();
  });

  test("11. Photo recognition uploads user image to /api/vision and renders Satya's natural reaction", async ({ page }) => {
    await setupChatMocks(page);

    let visionRequestBody: { image?: string; prompt?: string } | null = null;
    await page.route(/\/api\/vision(\?|$)/, async (route) => {
      visionRequestBody = route.request().postDataJSON() as { image?: string; prompt?: string };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          message: "oh wait that lighting is actually gorgeous, did you just take that?",
        }),
      });
    });

    await gotoChatReady(page);

    const pngBase64 = TINY_PNG_DATA_URL.split(",")[1];
    const fileInput = page.locator('input[type="file"]').first();
    await fileInput.setInputFiles({
      name: "sunset-walk.png",
      mimeType: "image/png",
      buffer: Buffer.from(pngBase64, "base64"),
    });

    const composer = page.getByPlaceholder("talk to me…");
    await composer.fill("what do you think of this shot?");
    await composer.press("Enter");

    await expect(
      page.getByText("oh wait that lighting is actually gorgeous, did you just take that?")
    ).toBeVisible({ timeout: 5000 });

    expect(visionRequestBody).not.toBeNull();
    expect(visionRequestBody?.image).toMatch(/^data:image\//);
    expect(visionRequestBody?.prompt).toContain("what do you think of this shot?");
  });

  test("12. Cross-chat memory extracts personal facts early and carries context into a new chat", async ({ page }) => {
    await setupChatMocks(page);

    let extracted = false;
    const chatPayloads: Array<{ memoryContext?: string; messages?: Array<{ content: string }> }> = [];

    await page.route(/\/api\/memory\/extract(\?|$)/, async (route) => {
      extracted = true;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ extracted: 1 }),
      });
    });

    await page.route(/\/api\/memory(\?|$)/, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          memoryContext: extracted ? "User has a golden retriever named Mochi." : null,
        }),
      });
    });

    await page.route(/\/api\/chat(\?|$)/, async (route) => {
      const payload = route.request().postDataJSON() as {
        memoryContext?: string;
        messages?: Array<{ content: string }>;
      };
      chatPayloads.push(payload);
      const reply = payload.memoryContext?.includes("Mochi")
        ? "let me guess — Mochi is waiting by the door again?"
        : "aww that sounds adorable, tell me more!";
      await route.fulfill({
        status: 200,
        contentType: "text/plain; charset=utf-8",
        body: reply,
      });
    });

    await gotoChatReady(page);
    const composer = page.getByPlaceholder("talk to me…");

    // Turn 1 & Turn 2 in Chat 1 -> triggers early turn-2 memory extraction + memoryContext refresh
    await composer.fill("I have a golden retriever named Mochi who loves sunset walks.");
    await composer.press("Enter");
    await expect(page.getByText("aww that sounds adorable, tell me more!")).toBeVisible();

    await composer.fill("He literally just stole my running socks again today.");
    await composer.press("Enter");
    await expect(page.getByText("He literally just stole my running socks again today.")).toBeVisible();

    // Wait briefly for fire-and-forget extraction + memory refresh to settle
    await expect.poll(() => extracted, { timeout: 4000 }).toBe(true);

    // Start a fresh conversation (Start Over -> Sure?)
    await page.getByRole("button", { name: /start over/i }).click();
    await page.getByRole("button", { name: /confirm clear conversation/i }).click();

    // Chat 2 should carry Mochi into /api/chat memoryContext
    await composer.fill("Guess who is sitting by the door right now?");
    await composer.press("Enter");
    await expect(page.getByText("let me guess — Mochi is waiting by the door again?")).toBeVisible();
    expect(chatPayloads[chatPayloads.length - 1]?.memoryContext).toContain("Mochi");
  });

  test("13. Phone call pickup greeting uses Satya's single voice cleanly without mode-selector clutter", async ({ page }) => {
    await setupChatMocks(page);

    const ttsBodies: Array<{ text?: string; voice?: string; mode?: string }> = [];
    await page.route(/\/api\/tts(\?|$)/, async (route) => {
      if (route.request().method() === "GET") {
        return route.fulfill({ status: 204, body: "" });
      }
      ttsBodies.push(route.request().postDataJSON() as { text?: string; voice?: string; mode?: string });
      await route.fulfill({
        status: 200,
        contentType: "audio/mpeg",
        headers: {
          "X-TTS-Engine": "edge-neural-v2",
          "X-TTS-Emotion": "warm",
        },
        body: Buffer.alloc(0),
      });
    });

    await gotoChatReady(page);

    // Open phone call -> pickup greeting fires with Satya's single consistent voice
    await page.locator("header").getByRole("button", { name: /call satya/i }).click();
    await expect.poll(() => ttsBodies.length, { timeout: 4000 }).toBeGreaterThan(0);
    expect(ttsBodies[0]?.voice).toBe("en-US-AvaMultilingualNeural");

    // End call cleanly
    const dialog = page.getByRole("dialog", { name: "Satya" });
    await dialog.getByRole("button", { name: "End call" }).click();
    await expect(dialog).toBeHidden();
  });

  test("14. Listen button shows immediate loading state, fires one single-voice TTS request, and stops cleanly without restarting", async ({ page }) => {
    await setupChatMocks(page);

    await page.route(/\/api\/chat(\?|$)/, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "text/plain; charset=utf-8",
        body: "Rainy evenings are the best. Just grab a warm drink and slow down.",
      });
    });

    const ttsRequests: Array<{ text?: string; voice?: string }> = [];
    await page.route(/\/api\/tts(\?|$)/, async (route) => {
      ttsRequests.push(route.request().postDataJSON() as { text?: string; voice?: string });
      // Hold slightly so we can assert immediate loading state before audio returns
      await new Promise((r) => setTimeout(r, 450));
      await route.fulfill({
        status: 200,
        contentType: "audio/mpeg",
        headers: {
          "X-TTS-Engine": "edge-neural-v2",
          "X-TTS-Voice": "en-US-AvaMultilingualNeural",
          "X-TTS-Emotion": "warm",
        },
        body: Buffer.alloc(0),
      });
    });

    await gotoChatReady(page);
    const composer = page.getByPlaceholder("talk to me…");
    await composer.fill("tell me about rainy evenings");
    await composer.press("Enter");

    const assistantRow = page.locator('[id^="msg-"]').filter({ hasText: "Rainy evenings are the best." });
    await expect(assistantRow).toBeVisible();

    // Click Listen -> immediate loading… feedback, single TTS request with Satya's voice
    const listenBtn = assistantRow.getByRole("button", { name: "Listen to this message" }).last();
    await listenBtn.click();
    const loadingBtn = assistantRow.getByRole("button", { name: "Loading voice, click to cancel" });
    await expect(loadingBtn).toBeVisible();

    // Cancel while loading -> immediately reverts to "listen" and never restarts
    await loadingBtn.click();
    await expect(listenBtn).toBeVisible();

    // Wait briefly to guarantee no stale request or restart fires
    await page.waitForTimeout(700);
    expect(ttsRequests.length).toBe(1);
    expect(ttsRequests[0]?.voice).toBe("en-US-AvaMultilingualNeural");
    await expect(listenBtn).toBeVisible();
  });

  test("15. Mobile viewport (390×844) renders clean chat and nocturnal Phone Call Mode with zero overflow or console errors", async ({ page }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.setViewportSize({ width: 390, height: 844 });
    await setupChatMocks(page);
    await gotoChatReady(page);

    // Zero horizontal overflow on mobile chat canvas
    const chatOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    );
    expect(chatOverflow).toBeLessThanOrEqual(1);

    // Open Phone Call Mode on mobile
    await page.locator("header").getByRole("button", { name: /call satya/i }).click();
    const dialog = page.getByRole("dialog", { name: "Satya" });
    await expect(dialog).toBeVisible();

    // AudioAura canvas & controls fit cleanly inside 390x844 with zero clipping/overflow
    const auraCanvas = dialog.locator("canvas").first();
    await expect(auraCanvas).toBeVisible();
    const auraBox = await auraCanvas.boundingBox();
    expect(auraBox).not.toBeNull();
    expect(auraBox!.x).toBeGreaterThanOrEqual(0);
    expect(auraBox!.x + auraBox!.width).toBeLessThanOrEqual(390);

    const endBtn = dialog.getByRole("button", { name: "End call" });
    const endBox = await endBtn.boundingBox();
    expect(endBox).not.toBeNull();
    expect(endBox!.y + endBox!.height).toBeLessThanOrEqual(844);

    // Minimize -> floating active-call pill fits inside 390px width
    await dialog.getByRole("button", { name: "Minimize call to chat" }).click();
    const miniBar = page.getByRole("region", { name: "Active call with Satya" });
    await expect(miniBar).toBeVisible();
    const miniBox = await miniBar.boundingBox();
    expect(miniBox).not.toBeNull();
    expect(miniBox!.x).toBeGreaterThanOrEqual(0);
    expect(miniBox!.x + miniBox!.width).toBeLessThanOrEqual(390);

    await miniBar.getByRole("button", { name: "End call" }).click();
    await expect(miniBar).toBeHidden();

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});
