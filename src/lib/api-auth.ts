/**
 * HER — API Route Authentication
 *
 * Shared auth validation for all API routes.
 * Verifies Supabase JWTs locally via `jose` (JWKS / HS256 secret) in <2ms
 * with a short-TTL verified-token cache fallback for zero-latency voice turns.
 *
 * Guest mode:
 *   When Supabase isn't configured or no Authorization header is supplied,
 *   requests pass through with userId = "guest".
 */

import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { createRemoteJWKSet, jwtVerify, decodeProtectedHeader, decodeJwt } from "jose";

// ── Types ──────────────────────────────────────────────────

export type AuthVerificationMethod =
  | "guest"
  | "cache"
  | "local_jwks"
  | "local_hs256"
  | "supabase_remote";

interface AuthSuccess {
  userId: string;
  error: null;
  authMethod?: AuthVerificationMethod;
  authMs?: number;
}

interface AuthFailure {
  userId: null;
  error: NextResponse;
}

type AuthResult = AuthSuccess | AuthFailure;

// ── Constants ──────────────────────────────────────────────

/** Max request body size: 12 MB (covers base64 images + message content) */
export const MAX_BODY_SIZE = 12 * 1024 * 1024;

/** Max single message content length: 10,000 characters */
export const MAX_MESSAGE_LENGTH = 10_000;

/** Max messages array length in a single request */
export const MAX_MESSAGES_COUNT = 60;

// ── Local JWT Verification & Short-TTL Cache ───────────────

let cachedJwksUrl = "";
let cachedJwks: ReturnType<typeof createRemoteJWKSet> | null = null;

interface VerifiedTokenEntry {
  userId: string;
  expiresAtMs: number;
}

const verifiedTokenCache = new Map<string, VerifiedTokenEntry>();
const MAX_TOKEN_CACHE_ENTRIES = 500;
const FALLBACK_CACHE_TTL_MS = 5 * 60 * 1000;

function getSupabaseJwks(supabaseUrl: string): ReturnType<typeof createRemoteJWKSet> {
  const normalized = supabaseUrl.replace(/\/$/, "");
  const jwksUrl = `${normalized}/auth/v1/.well-known/jwks.json`;
  if (!cachedJwks || cachedJwksUrl !== jwksUrl) {
    cachedJwksUrl = jwksUrl;
    cachedJwks = createRemoteJWKSet(new URL(jwksUrl));
  }
  return cachedJwks;
}

function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function getCachedVerifiedUser(tokenHash: string): string | null {
  const entry = verifiedTokenCache.get(tokenHash);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAtMs) {
    verifiedTokenCache.delete(tokenHash);
    return null;
  }
  // Touch LRU order
  verifiedTokenCache.delete(tokenHash);
  verifiedTokenCache.set(tokenHash, entry);
  return entry.userId;
}

function cacheVerifiedUser(tokenHash: string, userId: string, expSeconds?: number): void {
  if (verifiedTokenCache.size >= MAX_TOKEN_CACHE_ENTRIES) {
    const oldestKey = verifiedTokenCache.keys().next().value;
    if (oldestKey) verifiedTokenCache.delete(oldestKey);
  }
  const now = Date.now();
  const jwtExpMs = typeof expSeconds === "number" ? expSeconds * 1000 : now + FALLBACK_CACHE_TTL_MS;
  const expiresAtMs = Math.min(jwtExpMs, now + FALLBACK_CACHE_TTL_MS);
  if (expiresAtMs > now) {
    verifiedTokenCache.set(tokenHash, { userId, expiresAtMs });
  }
}

/**
 * Attempts sub-2ms cryptographic verification of a Supabase JWT using `jose`:
 * - Asymmetric tokens (ES256/RS256): verified via cached Supabase JWKS
 * - Symmetric tokens (HS256): verified via `SUPABASE_JWT_SECRET` when present
 *
 * Returns:
 * - `{ status: "ok", userId, exp }` on cryptographic pass
 * - `{ status: "invalid" }` when the token is malformed, expired, or fails signature verification
 * - `{ status: "fallback" }` when HS256 is used without `SUPABASE_JWT_SECRET` or JWKS is unreachable
 */
async function tryLocalJwtVerify(
  token: string,
  supabaseUrl: string
): Promise<
  | { status: "ok"; userId: string; exp?: number; method: "local_jwks" | "local_hs256" }
  | { status: "invalid" }
  | { status: "fallback" }
> {
  let alg: string | undefined;
  try {
    const header = decodeProtectedHeader(token);
    alg = header.alg;
  } catch {
    return { status: "invalid" };
  }

  const issuer = `${supabaseUrl.replace(/\/$/, "")}/auth/v1`;

  try {
    if (alg && alg.startsWith("HS")) {
      const jwtSecret = process.env.SUPABASE_JWT_SECRET?.trim();
      if (!jwtSecret) return { status: "fallback" };
      const { payload } = await jwtVerify(token, new TextEncoder().encode(jwtSecret), {
        issuer,
        clockTolerance: 5,
      });
      if (typeof payload.sub === "string" && payload.sub.length > 0) {
        return { status: "ok", userId: payload.sub, exp: payload.exp, method: "local_hs256" };
      }
      return { status: "invalid" };
    }

    const jwks = getSupabaseJwks(supabaseUrl);
    const { payload } = await jwtVerify(token, jwks, { issuer, clockTolerance: 5 });
    if (typeof payload.sub === "string" && payload.sub.length > 0) {
      return { status: "ok", userId: payload.sub, exp: payload.exp, method: "local_jwks" };
    }
    return { status: "invalid" };
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code;
    if (
      code === "ERR_JWT_EXPIRED" ||
      code === "ERR_JWS_SIGNATURE_VERIFICATION_FAILED" ||
      code === "ERR_JWT_CLAIM_VALIDATION_FAILED" ||
      code === "ERR_JWS_INVALID"
    ) {
      return { status: "invalid" };
    }
    // Network/JWKS fetch issue or unknown kid -> fall back cleanly to Supabase Auth API
    return { status: "fallback" };
  }
}

/** Test-only helper to reset the in-memory verified-token cache. */
export function _clearAuthTokenCache(): void {
  verifiedTokenCache.clear();
}

// ── Auth Validation ────────────────────────────────────────

/**
 * Validate an API request's authentication.
 *
 * Extracts the Bearer token from the Authorization header, verifies it locally
 * via `jose` (falling back to cached Supabase Auth verification), and returns
 * the authenticated user ID.
 */
export async function validateApiRequest(req: NextRequest): Promise<AuthResult> {
  const startMs = performance.now();
  const elapsed = () => Math.max(0, Math.round(performance.now() - startMs));

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!supabaseUrl || !supabaseAnonKey) {
    return { userId: "guest", error: null, authMethod: "guest", authMs: elapsed() };
  }

  const authHeader = req.headers.get("authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return { userId: "guest", error: null, authMethod: "guest", authMs: elapsed() };
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    return { userId: "guest", error: null, authMethod: "guest", authMs: elapsed() };
  }

  // 1. Sub-millisecond cache hit for recently verified tokens
  const tokenHash = hashToken(token);
  const cachedUserId = getCachedVerifiedUser(tokenHash);
  if (cachedUserId) {
    return { userId: cachedUserId, error: null, authMethod: "cache", authMs: elapsed() };
  }

  // 2. Local cryptographic JWT verification via jose (<2ms, zero per-turn Supabase RTT)
  const local = await tryLocalJwtVerify(token, supabaseUrl);
  if (local.status === "ok") {
    cacheVerifiedUser(tokenHash, local.userId, local.exp);
    return { userId: local.userId, error: null, authMethod: local.method, authMs: elapsed() };
  }
  if (local.status === "invalid") {
    return {
      userId: null,
      error: NextResponse.json(
        { error: "Invalid or expired session" },
        { status: 401 }
      ),
    };
  }

  // 3. Fallback: verify once with Supabase Auth API, then cache until expiry (max 5m)
  try {
    const supabase = createClient(
      supabaseUrl,
      supabaseAnonKey,
      {
        auth: { persistSession: false, autoRefreshToken: false },
      }
    );

    const { data, error } = await supabase.auth.getUser(token);

    if (error || !data.user) {
      return {
        userId: null,
        error: NextResponse.json(
          { error: "Invalid or expired session" },
          { status: 401 }
        ),
      };
    }

    let tokenExp: number | undefined;
    try {
      const decoded = decodeJwt(token);
      if (typeof decoded.exp === "number") tokenExp = decoded.exp;
    } catch {}

    cacheVerifiedUser(tokenHash, data.user.id, tokenExp);
    return { userId: data.user.id, error: null, authMethod: "supabase_remote", authMs: elapsed() };
  } catch {
    return {
      userId: null,
      error: NextResponse.json(
        { error: "Authentication failed" },
        { status: 401 }
      ),
    };
  }
}

// ── Input Validation Helpers ───────────────────────────────

/**
 * Enforce content-length limit on the raw request.
 * Returns an error response if the body is too large, null if OK.
 */
export function checkBodySize(req: NextRequest): NextResponse | null {
  const contentLength = req.headers.get("content-length");
  if (contentLength && parseInt(contentLength, 10) > MAX_BODY_SIZE) {
    return NextResponse.json(
      { error: "Request too large" },
      { status: 413 }
    );
  }
  return null;
}

/**
 * Truncate a message content string to the max allowed length.
 * Returns the original string if under the limit.
 */
export function sanitizeMessageContent(content: string): string {
  if (typeof content !== "string") return "";
  return content.length > MAX_MESSAGE_LENGTH
    ? content.slice(0, MAX_MESSAGE_LENGTH)
    : content;
}

// ── Shared Env & Cron Auth Helpers ─────────────────────────

/**
 * Resolve the NVIDIA chat API key consistently across all server routes
 * (chat, react, temporal, cron/notify, cron/nudge).
 * Supports NVIDIA_CHAT_API_KEY and the master NVIDIA_API_KEY fallback.
 */
export function resolveNvidiaChatApiKey(
  env: Record<string, string | undefined> = process.env
): string | null {
  const candidates = [env.NVIDIA_CHAT_API_KEY, env.NVIDIA_API_KEY];
  for (const raw of candidates) {
    const trimmed = raw?.trim();
    if (trimmed && !trimmed.startsWith("your_")) {
      return trimmed;
    }
  }
  return null;
}

/**
 * Verify cron endpoint authorization.
 * - Accepts `Authorization: Bearer <secret>`, `x-cron-secret`, or `?secret=`.
 * - Fails CLOSED in production when `CRON_SECRET` is unset so cron routes
 *   are never publicly triggerable.
 */
export function verifyCronAuth(
  req: NextRequest,
  env: Record<string, string | undefined> = process.env
): { ok: true; secret: string | null } | { ok: false; response: NextResponse } {
  const authHeader = req.headers.get("authorization");
  const secret =
    authHeader?.replace(/^Bearer\s+/i, "") ||
    req.headers.get("x-cron-secret") ||
    req.nextUrl.searchParams.get("secret");
  const expected = env.CRON_SECRET?.trim();

  if (!expected) {
    if (env.NODE_ENV === "production") {
      return {
        ok: false,
        response: NextResponse.json(
          { error: "CRON_SECRET not configured" },
          { status: 401 }
        ),
      };
    }
    return { ok: true, secret: secret ?? null };
  }

  if (secret !== expected) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    };
  }

  return { ok: true, secret: secret ?? null };
}
