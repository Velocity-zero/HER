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
  await page.route(/\/api\/tts(\?|$)/, (route) =>
    route.fulfill({ status: 200, contentType: "audio/mpeg", body: Buffer.alloc(0) })
  );
}

/** Navigate to /chat and wait for React client hydration + AuthProvider settle. */
async function gotoChatReady(page: Page) {
  await page.goto("/chat", { waitUntil: "networkidle" });
  // Header renders "Sign in" only after client hydration & AuthProvider loading=false
  await expect(page.locator("header").getByRole("button", { name: "Sign in" })).toBeVisible();
}

test.describe("Satyabhama (HER) End-to-End Application Suite", () => {
  test("1. Landing page renders Satyabhama identity and navigates cleanly to /chat", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await setupChatMocks(page);
    await page.goto("/", { waitUntil: "networkidle" });
    await expect(page.getByRole("heading", { name: "Satyabhama" })).toBeVisible();
    const cta = page.getByRole("link", { name: /say something/i });
    await expect(cta).toBeVisible();

    await Promise.all([
      page.waitForURL(/\/chat$/),
      cta.click(),
    ]);
    await expect(page.locator("header").getByText("Satya")).toBeVisible();
    await expect(page.getByPlaceholder("talk to me…")).toBeVisible();
    // P1: Single call entry point (header only, no duplicate in composer)
    await expect(page.getByRole("button", { name: /call satya/i })).toHaveCount(1);
    // P1: No double greeting on fresh chat (EmptyState renders greeting without duplicate bubble)
    await expect(page.locator('[id^="msg-"]')).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  });

  test("2. Starter chips prefill composer and conversation modes switch", async ({ page }) => {
    await setupChatMocks(page);
    await gotoChatReady(page);

    // Conversation mode pills visible on load
    const playfulBtn = page.getByRole("button", { name: "playful", exact: true });
    await expect(playfulBtn).toBeVisible();
    await playfulBtn.click();
    await expect(playfulBtn).toHaveAttribute("data-active", "true");

    // Starter suggestion chip prefills the composer
    const firstChip = page.locator('[aria-label^="Start conversation:"]').first();
    await expect(firstChip).toBeVisible();
    const chipText = (await firstChip.textContent())?.trim() || "";
    await firstChip.click();
    await expect(page.getByPlaceholder("talk to me…")).toHaveValue(chipText);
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
    await userRow.hover();
    await userRow.getByRole("button", { name: "Delete message" }).click();
    await expect(userRow.getByText("message deleted")).toBeVisible();
  });

  test("6. Phone call modal opens, connects with single Satya voice, mutes, toggles captions, and stops mic tracks on hangup", async ({ page }) => {
    await setupChatMocks(page);
    await gotoChatReady(page);

    // Open call from header
    await page.locator("header").getByRole("button", { name: /call satya/i }).click();

    // Modal visible with Satyabhama identity, transitions from calling… -> connected with timer
    await expect(page.getByRole("heading", { name: "Satyabhama" })).toBeVisible();
    const hangupBtn = page.getByTitle("End phone call (Esc)");
    await expect(hangupBtn).toBeVisible();
    await expect(page.getByText("00:00").or(page.getByText("00:01"))).toBeVisible({ timeout: 3000 });

    // Single signature voice: no multi-voice switcher clutter in call UI
    await expect(page.getByRole("button", { name: /^voice$/i })).toHaveCount(0);

    // Mute toggles UI and stops listening cleanly
    const muteBtn = page.getByRole("button", { name: /^mute$/i });
    await muteBtn.click();
    await expect(page.getByRole("button", { name: /^unmute$/i })).toBeVisible();

    // Toggle captions off & on
    const ccBtn = page.getByRole("button", { name: /captions/i });
    const captionParagraph = page.locator("main p").first();
    await expect(captionParagraph).toBeVisible();
    await ccBtn.click();
    await expect(captionParagraph).toBeHidden();
    await ccBtn.click();
    await expect(captionParagraph).toBeVisible();

    // End call -> modal closes and mic track was stopped
    await hangupBtn.click();
    await expect(hangupBtn).toBeHidden();

    const stoppedCount = await page.evaluate(
      () => (window as unknown as { __herStoppedTracks: string[] }).__herStoppedTracks.length
    );
    expect(stoppedCount).toBeGreaterThan(0);
  });

  test("7. Phone call surfaces microphone denied notice when mic permission is blocked", async ({ page }) => {
    await setupChatMocks(page, { denyMic: true });
    await gotoChatReady(page);

    await page.locator("header").getByRole("button", { name: /call/i }).click();
    await expect(page.getByText("Microphone Blocked")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByText("Microphone Blocked")).toBeHidden();
  });

  test("8. Image Studio opens, validates prompt, generates image, and displays image actions", async ({ page }) => {
    await setupChatMocks(page);
    await page.route(/\/api\/imagine(\?|$)/, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          image: TINY_PNG_DATA_URL,
          revisedPrompt: "Warm analog film sunset over quiet ocean waves",
        }),
      });
    });

    await gotoChatReady(page);
    await page.getByRole("button", { name: "Open image studio" }).click();
    await expect(page.getByText("image studio")).toBeVisible();

    // Submit a prompt
    const promptInput = page.locator("textarea").first();
    await promptInput.fill("warm sunset over ocean waves");
    await page.getByRole("button", { name: "create with satya" }).click();

    // Generated image + action buttons render in chat
    await expect(page.getByAltText("Generated image")).toBeVisible({ timeout: 5000 });
    await expect(page.getByRole("button", { name: "Save image" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Edit this image" })).toBeVisible();
  });

  test("9. Auth modal and Start Over confirmation work cleanly", async ({ page }) => {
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

  test("10. PWA manifest, service worker, security headers, and live API contracts pass", async ({ request }) => {
    // Security headers on /chat
    const chatPageRes = await request.get("/chat");
    expect(chatPageRes.status()).toBe(200);
    expect(chatPageRes.headers()["x-content-type-options"]).toBe("nosniff");
    expect(chatPageRes.headers()["x-frame-options"]).toBe("DENY");
    expect(chatPageRes.headers()["content-security-policy"]).toContain("default-src 'self'");

    // Manifest & all icons return 200
    const manifestRes = await request.get("/manifest.json");
    expect(manifestRes.status()).toBe(200);
    const manifest = await manifestRes.json();
    expect(manifest.short_name).toBe("Satya");
    expect(manifest.theme_color).toBe("#F7F2EA");
    for (const icon of manifest.icons as { src: string }[]) {
      const iconRes = await request.get(icon.src);
      expect(iconRes.status(), `Icon ${icon.src} should return 200`).toBe(200);
    }

    // Service worker returns 200 with no-cache and valid badge icon
    const swRes = await request.get("/sw.js");
    expect(swRes.status()).toBe(200);
    expect(swRes.headers()["cache-control"]).toContain("no-cache");
    const swBody = await swRes.text();
    expect(swBody).not.toContain("icon-72x72.png");
    expect(swBody).toContain("her-${data.conversationId}");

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

  test("11. Markdown rendering (bold, italic, code, lists, safe links) and Stop Generating work cleanly", async ({ page }) => {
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

  test("12. Image Studio is non-blocking so users can keep chatting while an image generates", async ({ page }) => {
    await setupChatMocks(page);

    // Delay /api/imagine so we can verify chat stays responsive while Studio generates
    await page.route(/\/api\/imagine(\?|$)/, async (route) => {
      await new Promise((r) => setTimeout(r, 1400));
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          image: TINY_PNG_DATA_URL,
          revisedPrompt: "Warm golden hour window light",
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
    await page.getByRole("button", { name: "Open image studio" }).click();
    // P2: Streamlined Fine-tune disclosure replaces technical "Advanced" label
    await expect(page.getByRole("button", { name: /fine-tune/i })).toBeVisible();

    const promptInput = page.locator("textarea").first();
    await promptInput.fill("golden hour window light");
    await page.getByRole("button", { name: "create with satya" }).click();

    // Generating placeholder is visible AND chat composer is immediately usable
    await expect(page.getByRole("status", { name: "Generating image" })).toBeVisible();
    const composer = page.getByPlaceholder("talk to me…");
    await composer.fill("hey are you still here?");
    await composer.press("Enter");

    await expect(page.getByText("still talking to you while that renders!")).toBeVisible();
    // Studio image finishes and lands in the conversation cleanly
    await expect(page.getByAltText("Generated image")).toBeVisible({ timeout: 5000 });
  });

  test("13. Photo recognition uploads user image to /api/vision and renders Satya's natural reaction", async ({ page }) => {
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

  test("14. Cross-chat memory extracts personal facts early and carries context into a new chat", async ({ page }) => {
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

  test("15. Expressive voice mode forwards active conversation mode to /api/tts during phone call", async ({ page }) => {
    await setupChatMocks(page);

    const ttsBodies: Array<{ text?: string; voice?: string; mode?: string }> = [];
    await page.route(/\/api\/tts(\?|$)/, async (route) => {
      ttsBodies.push(route.request().postDataJSON() as { text?: string; voice?: string; mode?: string });
      await route.fulfill({
        status: 200,
        contentType: "audio/mpeg",
        headers: {
          "X-TTS-Engine": "gemini-3.8-tts",
          "X-TTS-Emotion": "comfort",
        },
        body: Buffer.alloc(0),
      });
    });

    await gotoChatReady(page);

    // Select comfort mode before placing call
    const comfortBtn = page.getByRole("button", { name: "comfort", exact: true });
    await comfortBtn.click();
    await expect(comfortBtn).toHaveAttribute("data-active", "true");

    // Open phone call -> pickup greeting fires after 350ms with mode="comfort"
    await page.locator("header").getByRole("button", { name: /call satya/i }).click();
    await expect.poll(() => ttsBodies.length, { timeout: 4000 }).toBeGreaterThan(0);
    expect(ttsBodies[0]?.mode).toBe("comfort");

    // End call cleanly
    await page.getByTitle("End phone call (Esc)").click();
    await expect(page.getByTitle("End phone call (Esc)")).toBeHidden();
  });

  test("16. Listen button shows immediate loading state, fires one single-voice TTS request, and stops cleanly without restarting", async ({ page }) => {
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
});
