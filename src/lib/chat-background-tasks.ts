import type { Dispatch, SetStateAction } from "react";
import type { Message } from "@/lib/types";
import { generateId } from "@/lib/chat-store";
import { authFetch } from "@/lib/utils";
import { debug } from "@/lib/debug";
import { isImageRequest } from "@/lib/chat-image-intent";
import { uploadDataUrlToStorage, isDataUrl } from "@/lib/image-storage";
import { uploadAudioDataUrlToStorage } from "@/lib/audio-storage";
import {
  getEffectiveUserId,
  saveMessageToSupabase,
  touchConversation,
  getActiveConversationId,
  updateConversationTitle,
  type ConversationSummary,
} from "@/lib/supabase-persistence";

/**
 * Fire-and-forget: persist assistant message + touch conversation + refresh list.
 */
export async function persistAssistantMessage(
  convoId: string | null,
  userId: string,
  content: string,
  clientMessageId: string,
  imageUrl: string | undefined,
  refreshConversations: () => Promise<void>,
  audioUrl?: string,
  audioDuration?: number,
  isVoiceNote?: boolean
): Promise<void> {
  if (!convoId) return;

  let finalUrl = imageUrl;
  if (imageUrl && isDataUrl(imageUrl)) {
    finalUrl = await uploadDataUrlToStorage(userId, imageUrl);
  }
  let finalAudioUrl = audioUrl;
  if (audioUrl && isDataUrl(audioUrl)) {
    finalAudioUrl = await uploadAudioDataUrlToStorage(userId, audioUrl);
  }

  await saveMessageToSupabase({
    conversationId: convoId,
    userId,
    role: "assistant",
    content,
    imageUrl: finalUrl,
    audioUrl: finalAudioUrl,
    audioDuration,
    isVoiceNote,
    clientMessageId,
  }).catch(() => null);
  await touchConversation(convoId).catch(() => {});
  refreshConversations().catch(() => {});
}

/**
 * Smart session title: update conversation title from the first real user message.
 */
export async function maybeUpdateTitle(
  convoId: string,
  userMsgCount: number,
  userContent: string,
  setConversations: Dispatch<SetStateAction<ConversationSummary[]>>
): Promise<void> {
  if (userMsgCount !== 1) return;
  const raw = userContent.trim();
  if (!raw || raw === "(shared a photo)") return;
  const title = raw.length > 50 ? raw.slice(0, 50).trimEnd() + "\u2026" : raw;
  const ok = await updateConversationTitle(convoId, title).catch(() => false);
  if (ok) {
    setConversations((prev) =>
      prev.map((c) => (c.id === convoId ? { ...c, title } : c))
    );
  }
}

/**
 * HER auto-react: spontaneously reacts to the user's message ~30% of the time in text chat.
 */
export async function maybeHerReact(
  recentUserMessage: Message,
  herReplyText: string,
  handleReaction: (messageId: string, emoji: string, reactor: "user" | "her") => void,
  accessToken?: string | null
): Promise<void> {
  if (Math.random() > 0.3) return;
  if (recentUserMessage.content.trim().length < 8) return;

  try {
    const res = await authFetch(
      "/api/chat/react",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userMessage: recentUserMessage.content,
          herReply: herReplyText,
        }),
      },
      accessToken
    );

    if (!res.ok) return;
    const { emoji } = await res.json();
    if (emoji) {
      await new Promise((r) => setTimeout(r, 800 + Math.random() * 1200));
      handleReaction(recentUserMessage.id, emoji, "her");
    }
  } catch {
    // Non-critical
  }
}

/**
 * Implicit background image generation via /api/imagine/auto (suppressed during live calls).
 */
export async function maybeAutoGenerateImage(
  contextMessages: Message[],
  userId: string,
  convoId: string | null,
  accessToken: string | null,
  setMessages: Dispatch<SetStateAction<Message[]>>,
  setForceScrollTrigger: Dispatch<SetStateAction<number>>,
  refreshConversations: () => Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  const startingConvoId = convoId;
  const stillOnSameConversation = () => getActiveConversationId() === startingConvoId;

  try {
    if (signal?.aborted) return;

    const lastUser = [...contextMessages].reverse().find((m) => m.role === "user");
    if (!lastUser || isImageRequest(lastUser.content)) return;

    const payload = {
      userId,
      messages: contextMessages
        .filter((m) => m.id !== "greeting")
        .slice(-8)
        .map((m) => ({ role: m.role, content: m.content })),
    };

    const res = await authFetch(
      "/api/imagine/auto",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal,
      },
      accessToken
    );

    if (!res.ok || signal?.aborted || !stillOnSameConversation()) return;

    const data = (await res.json()) as {
      generated: boolean;
      image?: string;
      caption?: string;
    };

    if (!data.generated || !data.image || signal?.aborted || !stillOnSameConversation()) return;

    const captionText = data.caption ?? "here you go 😊";
    const newMessageId = generateId();

    setMessages((prev) => [
      ...prev,
      {
        id: newMessageId,
        role: "assistant",
        content: captionText,
        timestamp: Date.now(),
        image: data.image,
      },
    ]);
    setForceScrollTrigger((n) => n + 1);

    if (startingConvoId) {
      let finalUrl = data.image;
      if (isDataUrl(finalUrl)) {
        finalUrl = await uploadDataUrlToStorage(userId, finalUrl);
      }
      if (!stillOnSameConversation()) return;
      saveMessageToSupabase({
        conversationId: startingConvoId,
        userId,
        role: "assistant",
        content: captionText,
        imageUrl: finalUrl,
        clientMessageId: newMessageId,
      }).catch(() => {});
      touchConversation(startingConvoId).catch(() => {});
      refreshConversations().catch(() => {});
    }
  } catch {
    // Non-critical
  }
}

/**
 * Fire-and-forget cross-conversation memory extraction + ranked memory refresh.
 */
export function extractAndRefreshMemories(
  msgs: Message[],
  accessToken: string | null,
  onMemoryContext: (ctx: string) => void,
  explicitUserId?: string | null
): void {
  const userMsgs = msgs.filter((m) => m.role === "user");
  const totalUserChars = userMsgs.reduce((acc, m) => acc + m.content.trim().length, 0);
  if (userMsgs.length < 1 || totalUserChars < 15) return;

  const recentCtxForMemory = msgs.slice(-4).map((m) => m.content).join(" ").slice(0, 300);

  const userIdPromise = explicitUserId
    ? Promise.resolve(explicitUserId)
    : getEffectiveUserId();

  userIdPromise
    .then((userId) => {
      const payload = msgs
        .filter((m) => m.id !== "greeting" && !m.is_deleted && m.content.trim().length > 0)
        .map((m) => ({ role: m.role, content: m.content }));

      authFetch(
        "/api/memory/extract",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ userId, messages: payload }),
        },
        accessToken
      )
        .then((res) => res.json())
        .then((data) => {
          if (data.extracted > 0) {
            debug(`[HER] Extracted ${data.extracted} memories`);
            const ctxParam = recentCtxForMemory ? `&context=${encodeURIComponent(recentCtxForMemory)}` : "";
            authFetch(`/api/memory?userId=${encodeURIComponent(userId)}${ctxParam}`, {}, accessToken)
              .then((r) => r.json())
              .then((d) => {
                if (d.memoryContext) onMemoryContext(d.memoryContext);
              })
              .catch(() => {});
          }
        })
        .catch(() => {});
    })
    .catch(() => {});
}
