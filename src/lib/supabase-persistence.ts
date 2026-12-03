/**
 * HER — Supabase Persistence Layer
 *
 * Handles saving conversations and messages to Supabase.
 * All operations are fire-and-forget: failures are logged
 * but never block the chat UI or crash the app.
 *
 * Uses a stable anonymous device UUID stored in localStorage
 * until proper auth is added.
 */

import { getSupabaseClient, isSupabaseConfigured } from "./supabase-client";
import { getCurrentUser } from "./auth";

// ── localStorage Keys ──────────────────────────────────────

const DEVICE_USER_KEY = "her_device_user_id";
const ACTIVE_CONVO_KEY = "her_active_conversation_id";

// ── UUID Helper ────────────────────────────────────────────

function generateUUID(): string {
  // crypto.randomUUID is available in all modern browsers
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  // Fallback: v4-like UUID
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

// ── Device User ID ─────────────────────────────────────────

/**
 * Get or create a stable anonymous device user UUID.
 * Persisted in localStorage so it survives page reloads.
 */
export function getDeviceUserId(): string {
  if (typeof window === "undefined") return generateUUID();

  let id = localStorage.getItem(DEVICE_USER_KEY);
  if (id) return id;

  id = generateUUID();
  localStorage.setItem(DEVICE_USER_KEY, id);
  return id;
}

/**
 * Returns the best available user ID:
 *   1. Authenticated Supabase user ID (if signed in)
 *   2. Anonymous device UUID (fallback / guest mode)
 */
export async function getEffectiveUserId(): Promise<string> {
  try {
    const user = await getCurrentUser();
    if (user?.id) return user.id;
  } catch {
    // Fall through to device ID
  }
  return getDeviceUserId();
}

// ── Active Conversation ID ─────────────────────────────────

export function getActiveConversationId(): string | null {
  if (typeof window === "undefined") return null;
  return localStorage.getItem(ACTIVE_CONVO_KEY);
}

export function setActiveConversationId(id: string): void {
  if (typeof window === "undefined") return;
  localStorage.setItem(ACTIVE_CONVO_KEY, id);
}

export function clearActiveConversationId(): void {
  if (typeof window === "undefined") return;
  localStorage.removeItem(ACTIVE_CONVO_KEY);
}

// ── Profile ────────────────────────────────────────────────

/**
 * Ensure a profile row exists for this device user.
 * Uses upsert so it's safe to call repeatedly.
 */
export async function ensureProfile(userId: string): Promise<void> {
  const client = getSupabaseClient();
  if (!client) return;

  try {
    const { error } = await client.from("profiles").upsert(
      { id: userId, display_name: "Anonymous" },
      { onConflict: "id" }
    );
    if (error) {
      console.warn("[HER DB] Profile upsert failed:", error.message);
    }
  } catch (err) {
    console.warn("[HER DB] Profile upsert exception:", err);
  }
}

// ── Conversation ───────────────────────────────────────────

/**
 * Create a new conversation in Supabase.
 * Returns the conversation UUID, or null on failure.
 */
export async function createConversation(
  userId: string,
  title: string
): Promise<string | null> {
  const client = getSupabaseClient();
  if (!client) return null;

  try {
    const { data, error } = await client
      .from("conversations")
      .insert({
        user_id: userId,
        title: title.slice(0, 80), // Keep title short and clean
        last_message_at: new Date().toISOString(),
      })
      .select("id")
      .single();

    if (error) {
      console.warn("[HER DB] Create conversation failed:", error.message);
      return null;
    }

    const convoId = data.id as string;
    setActiveConversationId(convoId);
    return convoId;
  } catch (err) {
    console.warn("[HER DB] Create conversation exception:", err);
    return null;
  }
}

/**
 * Get or create the active conversation for this session.
 * If an active conversation ID exists locally, reuse it.
 * Otherwise, create a new one with the given title.
 */
export async function getOrCreateConversation(
  userId: string,
  firstMessageContent: string
): Promise<string | null> {
  // Check for existing active conversation
  const existing = getActiveConversationId();
  if (existing) return existing;

  // Derive a clean title from the first message
  const title =
    firstMessageContent.trim().slice(0, 60) ||
    "new conversation";

  return createConversation(userId, title);
}

// ── Messages ───────────────────────────────────────────────

/**
 * Save a single message to Supabase.
 * Non-blocking — failures are logged silently.
 */
export async function saveMessageToSupabase(params: {
  conversationId: string;
  userId: string;
  role: "user" | "assistant";
  content: string;
  imageUrl?: string;
  audioUrl?: string;
  audioDuration?: number;
  isVoiceNote?: boolean;
  voiceEmotion?: string;
  replyToId?: string;
  replyToContent?: string;
  replyToRole?: "user" | "assistant";
  /** Client-generated message ID — stored so reactions can find the row later */
  clientMessageId?: string;
}): Promise<string | null> {
  const client = getSupabaseClient();
  if (!client) return null;

  try {
    const { logPipelineStage } = await import("./pipeline-logger");
    logPipelineStage("Persistence (Before Save)", params.content);

    const basePayload = {
      conversation_id: params.conversationId,
      user_id: params.userId,
      role: params.role,
      content: params.content,
      image_url: params.imageUrl || null,
      reply_to_id: params.replyToId || null,
      reply_to_content: params.replyToContent || null,
      reply_to_role: params.replyToRole || null,
      client_message_id: params.clientMessageId || null,
    };

    const fullPayload = {
      ...basePayload,
      audio_url: params.audioUrl || null,
      audio_duration: params.audioDuration || null,
      is_voice_note: params.isVoiceNote || false,
      voice_emotion: params.voiceEmotion || null,
    };

    let { data, error } = await client.from("messages").insert(fullPayload).select("id, content").single();

    // Resilient fallback: if the database doesn't have the new voice note columns yet
    if (error && error.message?.includes("column")) {
      console.warn("[HER DB] Voice columns not present yet, falling back to base insert");
      const fallbackResult = await client.from("messages").insert(basePayload).select("id, content").single();
      data = fallbackResult.data;
      error = fallbackResult.error;
    }

    if (error) {
      console.warn(`[HER DB] Save ${params.role} message failed:`, error.message);
      return null;
    }

    if (data?.content) {
      logPipelineStage("Persistence (After Save Readback)", data.content);
    }

    return data?.id ?? null;
  } catch (err) {
    console.warn(`[HER DB] Save ${params.role} message exception:`, err);
    return null;
  }
}

/**
 * Update conversation metadata after a message cycle.
 */
export async function touchConversation(conversationId: string): Promise<void> {
  const client = getSupabaseClient();
  if (!client) return;

  try {
    const { error } = await client
      .from("conversations")
      .update({ last_message_at: new Date().toISOString() })
      .eq("id", conversationId);

    if (error) {
      console.warn("[HER DB] Touch conversation failed:", error.message);
    }
  } catch (err) {
    console.warn("[HER DB] Touch conversation exception:", err);
  }
}

/**
 * Save emoji reactions on a message.
 * Matches by client_message_id since the UI uses client-generated IDs.
 * Replaces the entire reactions JSONB object.
 * Non-blocking — failures are logged silently.
 */
export async function saveReactionToSupabase(
  clientMessageId: string,
  reactions: Record<string, string[]>
): Promise<void> {
  const client = getSupabaseClient();
  if (!client) return;

  try {
    const { error } = await client
      .from("messages")
      .update({ reactions })
      .eq("client_message_id", clientMessageId);

    if (error) {
      console.warn("[HER DB] Save reaction failed:", error.message);
    }
  } catch (err) {
    console.warn("[HER DB] Save reaction exception:", err);
  }
}

// ── Conversation History (Authenticated Users) ────────────

/** Lightweight conversation summary for the history list */
export interface ConversationSummary {
  id: string;
  title: string | null;
  created_at: string;
  last_message_at: string | null;
}

/**
 * Fetch all conversations for a given user.
 * Returns newest-first. Returns [] on failure or if unconfigured.
 */
export async function listUserConversations(
  userId: string
): Promise<ConversationSummary[]> {
  const client = getSupabaseClient();
  if (!client) return [];

  try {
    const { data, error } = await client
      .from("conversations")
      .select("id, title, created_at, last_message_at")
      .eq("user_id", userId)
      .order("last_message_at", { ascending: false, nullsFirst: false });

    if (error) {
      console.warn("[HER DB] List conversations failed:", error.message);
      return [];
    }

    return (data ?? []) as ConversationSummary[];
  } catch (err) {
    console.warn("[HER DB] List conversations exception:", err);
    return [];
  }
}

/** A raw DB message row mapped to something the UI can consume */
export interface DbMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  created_at: string;
  image_url: string | null;
  client_message_id?: string | null;
  audio_url?: string | null;
  audio_duration?: number | null;
  is_voice_note?: boolean | null;
  voice_emotion?: string | null;
  /** ID of the message being replied to (nullable) */
  reply_to_id: string | null;
  /** Snapshot of the quoted message content (nullable) */
  reply_to_content: string | null;
  /** Role of the quoted message sender (nullable) */
  reply_to_role: "user" | "assistant" | null;
  /** Emoji reactions as JSONB (nullable) */
  reactions: Record<string, string[]> | null;
  /** ISO timestamp of the last user edit (null = never edited) */
  edited_at: string | null;
  /** True when the message has been soft-deleted */
  is_deleted: boolean | null;
}

/**
 * Default page size for conversation message loading.
 * Kept small (30) so each load adds a manageable batch of DOM nodes
 * to the rendered list — mobile WebView struggles past ~100 nodes at once.
 */
export const MESSAGES_PAGE_SIZE = 30;

/**
 * Fetch the most recent N messages for a conversation, oldest-first.
 * Returns [] on failure.
 *
 * @param conversationId — the conversation to fetch from
 * @param limit          — max number of messages (default 50)
 */
export async function getConversationMessages(
  conversationId: string,
  limit: number = MESSAGES_PAGE_SIZE
): Promise<DbMessage[]> {
  const client = getSupabaseClient();
  if (!client) return [];

  try {
    const fullSelect = "id, client_message_id, role, content, created_at, image_url, audio_url, audio_duration, is_voice_note, voice_emotion, reply_to_id, reply_to_content, reply_to_role, reactions, edited_at, is_deleted";
    const baseSelect = "id, role, content, created_at, image_url, reply_to_id, reply_to_content, reply_to_role, reactions, edited_at, is_deleted";

    let { data, error } = await client
      .from("messages")
      .select(fullSelect)
      .eq("conversation_id", conversationId)
      .order("created_at", { ascending: false })
      .limit(limit);

    // Resilient fallback if table does not have voice note columns yet
    if (error && error.message?.includes("column")) {
      const fallback = await client
        .from("messages")
        .select(baseSelect)
        .eq("conversation_id", conversationId)
        .order("created_at", { ascending: false })
        .limit(limit);
      data = fallback.data as typeof data;
      error = fallback.error;
    }

    if (error) {
      console.warn("[HER DB] Get messages failed:", error.message);
      return [];
    }

    return ((data ?? []) as DbMessage[]).reverse();
  } catch (err) {
    console.warn("[HER DB] Get messages exception:", err);
    return [];
  }
}

/**
 * Fetch messages older than a given timestamp, oldest-first.
 * Used for "load older messages" pagination.
 *
 * @param conversationId — the conversation to fetch from
 * @param beforeIso      — ISO timestamp; messages strictly older are returned
 * @param limit          — max number of messages (default 50)
 */
export async function getOlderMessages(
  conversationId: string,
  beforeIso: string,
  limit: number = MESSAGES_PAGE_SIZE
): Promise<DbMessage[]> {
  const client = getSupabaseClient();
  if (!client) return [];

  try {
    const fullSelect = "id, client_message_id, role, content, created_at, image_url, audio_url, audio_duration, is_voice_note, voice_emotion, reply_to_id, reply_to_content, reply_to_role, reactions, edited_at, is_deleted";
    const baseSelect = "id, role, content, created_at, image_url, reply_to_id, reply_to_content, reply_to_role, reactions, edited_at, is_deleted";

    let { data, error } = await client
      .from("messages")
      .select(fullSelect)
      .eq("conversation_id", conversationId)
      .lt("created_at", beforeIso)
      .order("created_at", { ascending: false })
      .limit(limit);

    if (error && error.message?.includes("column")) {
      const fallback = await client
        .from("messages")
        .select(baseSelect)
        .eq("conversation_id", conversationId)
        .lt("created_at", beforeIso)
        .order("created_at", { ascending: false })
        .limit(limit);
      data = fallback.data as typeof data;
      error = fallback.error;
    }

    if (error) {
      console.warn("[HER DB] Get older messages failed:", error.message);
      return [];
    }

    return ((data ?? []) as DbMessage[]).reverse();
  } catch (err) {
    console.warn("[HER DB] Get older messages exception:", err);
    return [];
  }
}

/**
 * Count total messages in a conversation. Used to know if "load older" is available.
 */
export async function countConversationMessages(
  conversationId: string
): Promise<number> {
  const client = getSupabaseClient();
  if (!client) return 0;

  try {
    const { count, error } = await client
      .from("messages")
      .select("id", { count: "exact", head: true })
      .eq("conversation_id", conversationId);

    if (error) {
      console.warn("[HER DB] Count messages failed:", error.message);
      return 0;
    }

    return count ?? 0;
  } catch (err) {
    console.warn("[HER DB] Count messages exception:", err);
    return 0;
  }
}

/**
 * Update a conversation's title.
 * Useful after the first user message in a new conversation.
 * Returns true on success, false on failure.
 */
export async function updateConversationTitle(
  conversationId: string,
  title: string
): Promise<boolean> {
  const client = getSupabaseClient();
  if (!client) return false;

  try {
    const { error } = await client
      .from("conversations")
      .update({ title: title.slice(0, 80) })
      .eq("id", conversationId);

    if (error) {
      console.warn("[HER DB] Update title failed:", error.message);
      return false;
    }
    return true;
  } catch (err) {
    console.warn("[HER DB] Update title exception:", err);
    return false;
  }
}

/**
 * Delete a conversation and its messages.
 * Deletes messages first (in case no DB cascade), then the conversation.
 * Returns true on success, false on failure.
 */
export async function deleteConversation(
  conversationId: string
): Promise<boolean> {
  const client = getSupabaseClient();
  if (!client) return false;

  try {
    // Delete messages first (safe even if cascade exists)
    const { error: msgError } = await client
      .from("messages")
      .delete()
      .eq("conversation_id", conversationId);

    if (msgError) {
      console.warn("[HER DB] Delete messages failed:", msgError.message);
      return false;
    }

    // Then delete the conversation
    const { error: convoError } = await client
      .from("conversations")
      .delete()
      .eq("id", conversationId);

    if (convoError) {
      console.warn("[HER DB] Delete conversation failed:", convoError.message);
      return false;
    }

    return true;
  } catch (err) {
    console.warn("[HER DB] Delete conversation exception:", err);
    return false;
  }
}

// ── Initialization ─────────────────────────────────────────

/**
 * Rapport stats — used to determine relationship depth.
 */
export interface UserRapportStats {
  /** Total number of past conversations */
  totalConversations: number;
  /** Total number of user messages across all conversations */
  totalUserMessages: number;
}

/**
 * Fetch high-level stats about a user's history.
 * Used to compute rapport level for progressive bonding.
 * Returns zeros on failure (safe default = new user).
 */
export async function getUserRapportStats(
  userId: string
): Promise<UserRapportStats> {
  const client = getSupabaseClient();
  if (!client) return { totalConversations: 0, totalUserMessages: 0 };

  try {
    // Count conversations
    const { count: convoCount, error: convoErr } = await client
      .from("conversations")
      .select("id", { count: "exact", head: true })
      .eq("user_id", userId);

    if (convoErr) {
      console.warn("[HER DB] Rapport stats (convos) failed:", convoErr.message);
      return { totalConversations: 0, totalUserMessages: 0 };
    }

    // Count user messages across all their conversations
    const { count: msgCount, error: msgErr } = await client
      .from("messages")
      .select("id", { count: "exact", head: true })
      .eq("user_id", userId)
      .eq("role", "user");

    if (msgErr) {
      console.warn("[HER DB] Rapport stats (msgs) failed:", msgErr.message);
      return { totalConversations: convoCount ?? 0, totalUserMessages: 0 };
    }

    return {
      totalConversations: convoCount ?? 0,
      totalUserMessages: msgCount ?? 0,
    };
  } catch (err) {
    console.warn("[HER DB] Rapport stats exception:", err);
    return { totalConversations: 0, totalUserMessages: 0 };
  }
}

/**
 * One-time setup: ensure user has a profile.
 * Prefers the authenticated user ID; falls back to device UUID for guests.
 * Call this once when the chat page mounts.
 * Safe to call multiple times — idempotent.
 */
export async function initPersistence(): Promise<void> {
  if (!isSupabaseConfigured()) return;

  const userId = await getEffectiveUserId();
  await ensureProfile(userId);
}

// ── Message Edit / Delete ──────────────────────────────────

/**
 * Edit a user message's content in Supabase.
 *
 * Looks up the row by UUID (id) OR by client_message_id so it works
 * for both DB-loaded messages and freshly-sent optimistic ones.
 *
 * Returns { ok: true } on success, { ok: false, reason } on any failure.
 * Callers should roll back the optimistic UI on failure.
 */
export async function editMessage(
  messageId: string,
  userId: string,
  newContent: string
): Promise<{ ok: boolean; reason?: string }> {
  const client = getSupabaseClient();
  if (!client) return { ok: false, reason: "supabase not configured" };

  try {
    // Verify ownership + role before mutating.
    // Accept both the DB UUID and the client_message_id so the caller
    // doesn't need to track which kind of id it has.
    const { data: row, error: lookupErr } = await client
      .from("messages")
      .select("id, user_id, role, is_deleted, conversation_id")
      .or(`id.eq.${messageId},client_message_id.eq.${messageId}`)
      .maybeSingle();

    if (lookupErr) return { ok: false, reason: lookupErr.message };
    if (!row) return { ok: false, reason: "not found" };
    if (row.user_id !== userId) return { ok: false, reason: "not owner" };
    if (row.role !== "user") return { ok: false, reason: "not a user message" };
    if (row.is_deleted) return { ok: false, reason: "already deleted" };
    if (!newContent.trim()) return { ok: false, reason: "empty content" };

    const { error: updateErr } = await client
      .from("messages")
      .update({
        content: newContent,
        edited_at: new Date().toISOString(),
      })
      .eq("id", row.id);

    if (updateErr) return { ok: false, reason: updateErr.message };
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Soft-delete a user message.
 *
 * Sets is_deleted = true, deleted_at = now. The DB row is kept so reactions,
 * reply anchors, and conversation structure stay intact. The UI shows a
 * tombstone in place of the message and future prompts exclude it.
 */
export async function softDeleteMessage(
  messageId: string,
  userId: string
): Promise<{ ok: boolean; reason?: string }> {
  const client = getSupabaseClient();
  if (!client) return { ok: false, reason: "supabase not configured" };

  try {
    const { data: row, error: lookupErr } = await client
      .from("messages")
      .select("id, user_id, role, is_deleted")
      .or(`id.eq.${messageId},client_message_id.eq.${messageId}`)
      .maybeSingle();

    if (lookupErr) return { ok: false, reason: lookupErr.message };
    if (!row) return { ok: false, reason: "not found" };
    if (row.user_id !== userId) return { ok: false, reason: "not owner" };
    if (row.role !== "user") return { ok: false, reason: "not a user message" };
    if (row.is_deleted) return { ok: true }; // idempotent

    const { error: deleteErr } = await client
      .from("messages")
      .update({
        is_deleted: true,
        deleted_at: new Date().toISOString(),
      })
      .eq("id", row.id);

    if (deleteErr) return { ok: false, reason: deleteErr.message };
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
