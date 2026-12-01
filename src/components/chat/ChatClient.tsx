"use client";

import { useState, useCallback, useRef, useEffect, useMemo } from "react";
import { Message } from "@/lib/types";
import {
  generateId,
  loadSession,
  saveMessages,
  clearSession,
  saveConversationGreeting,
  loadConversationGreeting,
  clearConversationGreeting,
} from "@/lib/chat-store";
import {
  createSurfaceCopyBundle,
  getBaselineSurfaceCopyBundle,
  GREETING_POOL,
  type SurfaceCopyBundle,
} from "@/lib/surface-copy";
import { buildContinuity, buildContinuityBlock } from "@/lib/continuity";
import { analyzeInteractionPattern, saveInteractionPattern } from "@/lib/interaction-patterns";
import { selectResponseMode } from "@/lib/response-mode";
import { checkRepetition } from "@/lib/anti-repetition-runtime";
import { authFetch } from "@/lib/utils";
import { logPipelineStage } from "@/lib/pipeline-logger";
import {
  initPersistence,
  getDeviceUserId,
  getEffectiveUserId,
  getOrCreateConversation,
  saveMessageToSupabase,
  saveReactionToSupabase,
  clearActiveConversationId,
  setActiveConversationId,
  getActiveConversationId,
  listUserConversations,
  getConversationMessages,
  getOlderMessages,
  countConversationMessages,
  MESSAGES_PAGE_SIZE,
  updateConversationTitle,
  deleteConversation,
  getUserRapportStats,
  editMessage as editMessageInDB,
  softDeleteMessage as softDeleteMessageInDB,
  type ConversationSummary,
  type DbMessage,
} from "@/lib/supabase-persistence";
import { computeRapportLevel, type RapportLevel } from "@/lib/rapport";
import { detectUserTimezone } from "@/lib/notification-settings";
import { uploadDataUrlToStorage, isDataUrl } from "@/lib/image-storage";
import { uploadAudioDataUrlToStorage } from "@/lib/audio-storage";
import { setAppBusyForReload } from "@/lib/sw-reload-guard";
import { routeImageType } from "@/lib/image-router";
import { markConversationSeen, getUnreadConversationIds } from "@/lib/conversation-seen";
import { debug } from "@/lib/debug";
import { SATYA_VOICE } from "@/lib/voice-styles";
import { isImageRequest, extractImagePrompt, detectExplicitImageType } from "@/lib/chat-image-intent";
import {
  persistAssistantMessage,
  maybeUpdateTitle,
  maybeHerReact,
  maybeAutoGenerateImage,
  extractAndRefreshMemories,
} from "@/lib/chat-background-tasks";
import { useAuth } from "@/components/AuthProvider";
import { usePhoneCall } from "@/hooks/usePhoneCall";
import type { VoiceEmotion } from "@/lib/use-speech-recognition";
import ChatHeader from "@/components/chat/ChatHeader";
import ChatWindow from "@/components/chat/ChatWindow";
import MessageBubble from "@/components/chat/MessageBubble";
import ChatInput, { type VoiceNoteMeta } from "@/components/chat/ChatInput";
import TypingIndicator from "@/components/chat/TypingIndicator";
import HistoryDrawer from "@/components/chat/HistoryDrawer";
import EmptyState from "@/components/chat/EmptyState";
import AuthModal from "@/components/AuthModal";
import PhoneCallModal from "@/components/chat/PhoneCallModal";

function createGreeting(content: string): Message {
  return { id: "greeting", role: "assistant", content, timestamp: 0 };
}

function sanitizeReactions(raw: unknown): Record<string, string[]> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key.startsWith("_")) continue;
    if (Array.isArray(value) && value.every((v) => typeof v === "string")) {
      out[key] = value as string[];
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function dbMessageToUiMessage(dbMsg: DbMessage): Message {
  const cleanReactions = sanitizeReactions(dbMsg.reactions);
  return {
    id: dbMsg.id,
    role: dbMsg.role,
    content: dbMsg.content.replace(/\s*\[user reacted to this: [^\]]*\]/g, ""),
    timestamp: new Date(dbMsg.created_at).getTime(),
    ...(dbMsg.image_url ? { image: dbMsg.image_url } : {}),
    ...(dbMsg.audio_url ? { audioUrl: dbMsg.audio_url } : {}),
    ...(typeof dbMsg.audio_duration === "number" ? { audioDuration: dbMsg.audio_duration } : {}),
    ...(dbMsg.is_voice_note ? { isVoiceNote: true } : {}),
    ...(dbMsg.voice_emotion ? { voiceEmotion: dbMsg.voice_emotion } : {}),
    ...(dbMsg.reply_to_id && dbMsg.reply_to_content && dbMsg.reply_to_role
      ? { replyTo: { id: dbMsg.reply_to_id, content: dbMsg.reply_to_content, role: dbMsg.reply_to_role } }
      : {}),
    ...(cleanReactions ? { reactions: cleanReactions } : {}),
    ...(dbMsg.edited_at ? { edited_at: dbMsg.edited_at } : {}),
    ...(dbMsg.is_deleted ? { is_deleted: true } : {}),
  };
}

const LOCAL_VISION = ["okay let me see…", "looking…"];
const LOCAL_IMAGE_CAPTIONS = ["here you go", "okay how's this"];
const LOCAL_IMAGE_FAIL = [
  "that didn't work — try again?",
  "image generation broke — give it another shot?",
];
const LOCAL_VISION_FAIL = [
  "couldn't read that image — try another one?",
  "got nothing from that — try again?",
];

function pickRandom(pool: string[]): string {
  return pool[Math.floor(Math.random() * pool.length)];
}

export default function ChatClient() {
  const { user, session, isAuthenticated, loading: authLoading } = useAuth();

  const accessTokenRef = useRef<string | null>(null);
  accessTokenRef.current = session?.access_token ?? null;
  const userIdRef = useRef<string | null>(null);
  userIdRef.current = user?.id ?? null;

  const [surfaceCopy, setSurfaceCopy] = useState<SurfaceCopyBundle>(getBaselineSurfaceCopyBundle);
  const [messages, setMessages] = useState<Message[]>(() => [createGreeting(GREETING_POOL[0])]);
  const [isTyping, setIsTyping] = useState(false);
  const [isStreaming, setIsStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hydrated, setHydrated] = useState(false);

  // History drawer & auth modal state
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [activeConvoId, setActiveConvoId] = useState<string | null>(null);
  const [loadingConvo, setLoadingConvo] = useState(false);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);

  const sendingRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const autoImageAbortRef = useRef<AbortController | null>(null);
  const explicitImageAbortRef = useRef<AbortController | null>(null);

  const [sessionKey, setSessionKey] = useState(0);
  const [forceScrollTrigger, setForceScrollTrigger] = useState(0);

  const [retryContent, setRetryContent] = useState<{
    content: string;
    image?: string;
    replyTo?: Message["replyTo"];
    voiceNoteMeta?: VoiceNoteMeta;
    voiceEmotion?: VoiceEmotion;
    existingUserMessage?: Message;
  } | null>(null);

  const [replyingTo, setReplyingTo] = useState<Message["replyTo"] | null>(null);

  const [rapportLevel, setRapportLevel] = useState<RapportLevel>(0);
  const rapportStatsRef = useRef({ totalConversations: 0, totalUserMessages: 0 });
  const [memoryContext, setMemoryContext] = useState<string | null>(null);
  const [interactionContext, setInteractionContext] = useState<string | null>(null);

  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const surfaceCopyRef = useRef(surfaceCopy);
  surfaceCopyRef.current = surfaceCopy;

  const handleSendVoiceMessageRef = useRef<(text: string, emotion?: VoiceEmotion) => void>(() => {});
  const phoneCall = usePhoneCall({
    messagesRef,
    abortRef,
    onVoiceTranscript: (text, emotion) => handleSendVoiceMessageRef.current(text, emotion),
  });

  // Defer SW auto-reloads while on a live call or mid-reply
  useEffect(() => {
    setAppBusyForReload("chat-activity", phoneCall.isCallOpen || isTyping || isStreaming);
    return () => setAppBusyForReload("chat-activity", false);
  }, [phoneCall.isCallOpen, isTyping, isStreaming]);

  const extractMemoryRef = useRef<(msgs: Message[]) => void>(() => {});
  extractMemoryRef.current = (msgs: Message[]) => {
    extractAndRefreshMemories(msgs, accessTokenRef.current, setMemoryContext);
  };

  const handleReactionRef = useRef<(messageId: string, emoji: string, reactor: "user" | "her") => void>(() => {});

  // Load rapport stats + cross-conversation memory on mount
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const userId = await getEffectiveUserId();
        if (cancelled) return;

        const initialCtx = messagesRef.current
          .filter((m) => m.id !== "greeting")
          .slice(-4)
          .map((m) => m.content)
          .join(" ")
          .slice(0, 300);
        const ctxParam = initialCtx ? `&context=${encodeURIComponent(initialCtx)}` : "";

        const [stats, memRes] = await Promise.all([
          getUserRapportStats(userId).catch(() => ({ totalConversations: 0, totalUserMessages: 0 })),
          authFetch(`/api/memory?userId=${encodeURIComponent(userId)}${ctxParam}`, {}, accessTokenRef.current)
            .then((r) => r.json())
            .catch(() => ({ memoryContext: null })),
        ]);
        if (cancelled) return;

        rapportStatsRef.current = stats;
        const currentUserMsgs = messagesRef.current.filter((m) => m.role === "user").length;
        const level = computeRapportLevel({ ...stats, currentMessageCount: currentUserMsgs });
        setRapportLevel(level);

        if (level > 0 && messagesRef.current.length === 1 && messagesRef.current[0].id === "greeting") {
          const freshCopy = createSurfaceCopyBundle(level);
          setSurfaceCopy(freshCopy);
          setMessages([createGreeting(freshCopy.greeting)]);
        }

        if (memRes?.memoryContext) {
          setMemoryContext(memRes.memoryContext);
          debug("[HER] Memory loaded");
        } else if (stats.totalConversations >= 2) {
          const bfRes = await authFetch(
            "/api/memory/backfill",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ userId }),
            },
            accessTokenRef.current
          )
            .then((r) => r.json())
            .catch(() => null);
          if (cancelled) return;
          if (bfRes?.extracted > 0) {
            const refreshed = await authFetch(
              `/api/memory?userId=${encodeURIComponent(userId)}${ctxParam}`,
              {},
              accessTokenRef.current
            )
              .then((r) => r.json())
              .catch(() => null);
            if (!cancelled && refreshed?.memoryContext) {
              setMemoryContext(refreshed.memoryContext);
            }
          }
        }
      } catch {}
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Load behavioral interaction signals per conversation
  useEffect(() => {
    getEffectiveUserId()
      .then((userId) => {
        const url =
          `/api/interaction?userId=${encodeURIComponent(userId)}` +
          (activeConvoId ? `&conversationId=${encodeURIComponent(activeConvoId)}` : "");
        authFetch(url, {}, accessTokenRef.current)
          .then((res) => res.json())
          .then((data) => {
            if (typeof data?.interactionContext === "string" || data?.interactionContext === null) {
              setInteractionContext(data.interactionContext);
            }
          })
          .catch(() => {});
      })
      .catch(() => {});
  }, [activeConvoId]);

  // Hydrate local session on mount
  useEffect(() => {
    const saved = loadSession();
    const freshCopy = createSurfaceCopyBundle(rapportLevel);
    setSurfaceCopy(freshCopy);
    if (saved && saved.messages.length > 0) {
      setMessages(saved.messages);
    } else {
      setMessages([createGreeting(freshCopy.greeting)]);
    }
    setHydrated(true);

    const storedConvoId = getActiveConversationId();
    if (storedConvoId) setActiveConvoId(storedConvoId);

    initPersistence().catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Persist messages locally when hydrated
  useEffect(() => {
    if (!hydrated) return;
    const persistable = messages.filter((m) => !m.imageLoading && !m.isPlaceholder);
    saveMessages(persistable, !isStreaming);
  }, [messages, hydrated, isStreaming]);

  // Cleanup active requests on unmount
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      autoImageAbortRef.current?.abort();
      autoImageAbortRef.current = null;
      explicitImageAbortRef.current?.abort();
      explicitImageAbortRef.current = null;
    };
  }, []);

  const activeConvoLastMessageAtRef = useRef<string | null>(null);

  const loadConversationMessages = useCallback(async (conversationId: string) => {
    extractMemoryRef.current(messagesRef.current);

    abortRef.current?.abort();
    abortRef.current = null;
    autoImageAbortRef.current?.abort();
    autoImageAbortRef.current = null;
    explicitImageAbortRef.current?.abort();
    explicitImageAbortRef.current = null;

    setLoadingConvo(true);
    sendingRef.current = false;

    const [dbMessages, total] = await Promise.all([
      getConversationMessages(conversationId),
      countConversationMessages(conversationId),
    ]);

    const storedGreeting = loadConversationGreeting(conversationId);

    if (dbMessages.length > 0) {
      const uiMessages: Message[] = dbMessages.map(dbMessageToUiMessage);
      if (storedGreeting) {
        uiMessages.unshift(createGreeting(storedGreeting));
      }
      setMessages(uiMessages);
      setHasMoreMessages(total > dbMessages.length);

      const convoCtx = uiMessages
        .filter((m) => m.id !== "greeting")
        .slice(-4)
        .map((m) => m.content)
        .join(" ")
        .slice(0, 300);
      if (convoCtx) {
        getEffectiveUserId()
          .then((uid) =>
            authFetch(
              `/api/memory?userId=${encodeURIComponent(uid)}&context=${encodeURIComponent(convoCtx)}`,
              {},
              accessTokenRef.current
            )
          )
          .then((r) => r.json())
          .then((d) => {
            if (d?.memoryContext) setMemoryContext(d.memoryContext);
          })
          .catch(() => {});
      }
    } else {
      const greetingText = storedGreeting ?? surfaceCopyRef.current.greeting;
      setMessages([createGreeting(greetingText)]);
      setHasMoreMessages(false);
    }

    setActiveConvoId(conversationId);
    setActiveConversationId(conversationId);
    activeConvoLastMessageAtRef.current =
      dbMessages.length > 0 ? dbMessages[dbMessages.length - 1].created_at : null;
    markConversationSeen(conversationId);
    setLoadingConvo(false);
    setIsTyping(false);
    setIsStreaming(false);
    setRetryContent(null);
    setReplyingTo(null);
    sendingRef.current = false;
    setSessionKey((k) => k + 1);
    setForceScrollTrigger((n) => n + 1);
    setError(null);
  }, []);

  const loadConvoRef = useRef(loadConversationMessages);
  loadConvoRef.current = loadConversationMessages;

  // Load conversation history when auth resolves
  useEffect(() => {
    if (authLoading || !isAuthenticated || !user?.id) return;

    let cancelled = false;
    setHistoryLoading(true);

    listUserConversations(user.id).then((convos) => {
      if (cancelled) return;
      setConversations(convos);
      setHistoryLoading(false);

      let targetId: string | null = null;
      if (typeof window !== "undefined") {
        const params = new URLSearchParams(window.location.search);
        const fromUrl = params.get("c");
        if (fromUrl && convos.some((c) => c.id === fromUrl)) {
          targetId = fromUrl;
          window.history.replaceState({}, "", window.location.pathname);
        }
      }
      if (!targetId) {
        const storedId = getActiveConversationId();
        if (storedId && convos.some((c) => c.id === storedId)) {
          targetId = storedId;
        }
      }
      if (targetId) loadConvoRef.current(targetId);
    });

    return () => {
      cancelled = true;
    };
  }, [authLoading, isAuthenticated, user?.id]);

  // Listen for SW notification taps
  useEffect(() => {
    if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;
    const onMessage = (e: MessageEvent) => {
      const data = e.data;
      if (data?.type === "her:open-conversation" && typeof data.conversationId === "string") {
        loadConvoRef.current(data.conversationId);
      }
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, []);

  const handleSelectConversation = useCallback(
    (conversationId: string) => {
      if (loadingConvo || conversationId === activeConvoId) return;
      phoneCall.voicePlayerRef.current.stopSpeaking();
      phoneCall.setSpeakingMessageId(null);
      loadConversationMessages(conversationId);
    },
    [loadConversationMessages, loadingConvo, activeConvoId, phoneCall]
  );

  const refreshConversations = useCallback(async () => {
    if (!isAuthenticated || !user?.id) return;
    const convos = await listUserConversations(user.id);
    setConversations(convos);

    if (activeConvoId && !sendingRef.current && !loadingConvo) {
      const activeSummary = convos.find((c) => c.id === activeConvoId);
      const serverTs = activeSummary?.last_message_at ?? null;
      if (serverTs && activeConvoLastMessageAtRef.current && serverTs > activeConvoLastMessageAtRef.current) {
        activeConvoLastMessageAtRef.current = serverTs;
        const latestDb = await getConversationMessages(activeConvoId).catch(() => []);
        if (latestDb.length > 0 && getActiveConversationId() === activeConvoId) {
          const latestUi = latestDb.map(dbMessageToUiMessage);
          setMessages((prev) => {
            const existingIds = new Set(prev.map((m) => m.id));
            const incoming = latestUi.filter((m) => !existingIds.has(m.id));
            return incoming.length > 0 ? [...prev, ...incoming] : prev;
          });
          markConversationSeen(activeConvoId);
        }
      } else if (serverTs && !activeConvoLastMessageAtRef.current) {
        activeConvoLastMessageAtRef.current = serverTs;
      }
    }
  }, [isAuthenticated, user?.id, activeConvoId, loadingConvo]);

  const unreadIds = useMemo(
    () => getUnreadConversationIds(conversations, activeConvoId),
    [conversations, activeConvoId]
  );

  useEffect(() => {
    if (!isAuthenticated || !user?.id) return;
    const tick = () => {
      refreshConversations().catch(() => {});
    };
    const interval = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") tick();
    }, 60_000);
    const onVisible = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [isAuthenticated, user?.id, refreshConversations]);

  const handleLoadOlder = useCallback(async () => {
    if (!activeConvoId || loadingOlder || !hasMoreMessages) return;
    const current = messagesRef.current;
    const oldest = current.find((m) => m.id !== "greeting");
    if (!oldest) return;

    setLoadingOlder(true);
    try {
      const older = await getOlderMessages(activeConvoId, new Date(oldest.timestamp).toISOString());
      if (older.length > 0) {
        const olderUi = older.map(dbMessageToUiMessage);
        const existingIds = new Set(current.map((m) => m.id));
        const fresh = olderUi.filter((m) => !existingIds.has(m.id));
        if (fresh.length > 0) setMessages([...fresh, ...current]);
        if (older.length < MESSAGES_PAGE_SIZE) setHasMoreMessages(false);
      } else {
        setHasMoreMessages(false);
      }
    } catch {
      setError("couldn't load older messages — try scrolling again in a sec");
    } finally {
      setLoadingOlder(false);
    }
  }, [activeConvoId, loadingOlder, hasMoreMessages]);

  const LOCAL_IMAGE = useMemo(
    () => [surfaceCopy.imageGeneratingLabel, "working on it…"],
    [surfaceCopy.imageGeneratingLabel]
  );

  // ── Core Send Handler (Zero Pre-Chat Waterfall + Parallel Persistence + Call-Throttled Rendering) ──
  const handleSend = useCallback(
    async (
      content: string,
      image?: string,
      voiceNoteMeta?: VoiceNoteMeta,
      voiceEmotion?: VoiceEmotion,
      retryExistingMessage?: Message
    ) => {
      if (sendingRef.current) return;
      sendingRef.current = true;
      setError(null);
      setRetryContent(null);

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      const isInCall = phoneCall.isCallOpenRef.current;
      const activeEmotion =
        voiceEmotion || (isInCall ? phoneCall.lastDetectedVoiceEmotionRef.current : undefined);

      const isRetry = !!retryExistingMessage;
      const currentReply = isRetry ? (retryExistingMessage.replyTo ?? null) : replyingTo;

      const userMessage: Message = retryExistingMessage ?? {
        id: generateId(),
        role: "user",
        content: content || (voiceNoteMeta?.isVoiceNote ? "🎙️ Voice message" : image ? "(shared a photo)" : ""),
        timestamp: Date.now(),
        ...(image ? { image } : {}),
        ...(currentReply ? { replyTo: { ...currentReply } } : {}),
        ...(voiceNoteMeta?.isVoiceNote
          ? {
              audioUrl: voiceNoteMeta.audioUrl,
              audioDuration: voiceNoteMeta.audioDuration,
              isVoiceNote: true,
              voiceEmotion: voiceEmotion?.summary || voiceNoteMeta.voiceEmotion,
            }
          : activeEmotion
          ? { voiceEmotion: activeEmotion.summary }
          : {}),
      };

      if (!isRetry) setReplyingTo(null);

      const updatedMessages: Message[] = isRetry
        ? messagesRef.current
        : [...messagesRef.current, userMessage];
      if (!isRetry) {
        messagesRef.current = updatedMessages;
        setMessages(updatedMessages);
      }
      setIsTyping(true);
      setForceScrollTrigger((n) => n + 1);

      // Compute userMsgCount & continuity ONCE per turn (eliminates redundant scans)
      const userMsgCount = updatedMessages.filter((m) => m.role === "user").length;

      // P0 Latency Fix: Resolve userId synchronously & run conversation creation IN PARALLEL
      // with the LLM/API request instead of blocking first-turn TTFT on a Supabase DB round-trip.
      const userId = userIdRef.current || getDeviceUserId();
      const convoIdPromise: Promise<string | null> = isRetry
        ? Promise.resolve(activeConvoId)
        : activeConvoId
        ? (() => {
            maybeUpdateTitle(activeConvoId, userMsgCount, userMessage.content, setConversations);
            return Promise.resolve(activeConvoId);
          })()
        : getOrCreateConversation(userId, userMessage.content)
            .then((newId) => {
              if (newId) {
                setActiveConvoId(newId);
                setActiveConversationId(newId);
                const currentGreeting = messagesRef.current[0];
                if (currentGreeting?.id === "greeting" && currentGreeting.content) {
                  saveConversationGreeting(newId, currentGreeting.content);
                }
              }
              return newId;
            })
            .catch(() => null);

      // Non-blocking background persistence of user message
      if (!isRetry) {
        convoIdPromise.then(async (resolvedConvoId) => {
          if (!resolvedConvoId) return;
          try {
            let userImageUrl: string | undefined = image || undefined;
            if (userImageUrl && isDataUrl(userImageUrl)) {
              userImageUrl = await uploadDataUrlToStorage(userId, userImageUrl);
            }
            let userAudioUrl: string | undefined = userMessage.audioUrl;
            if (userAudioUrl && isDataUrl(userAudioUrl)) {
              userAudioUrl = await uploadAudioDataUrlToStorage(userId, userAudioUrl);
            }
            saveMessageToSupabase({
              conversationId: resolvedConvoId,
              userId,
              role: "user",
              content: userMessage.content,
              imageUrl: userImageUrl,
              audioUrl: userAudioUrl,
              audioDuration: userMessage.audioDuration,
              isVoiceNote: userMessage.isVoiceNote,
              voiceEmotion: userMessage.voiceEmotion,
              clientMessageId: userMessage.id,
              ...(currentReply
                ? {
                    replyToId: currentReply.id,
                    replyToContent: currentReply.content,
                    replyToRole: currentReply.role,
                  }
                : {}),
            }).catch(() => {});
          } catch (err) {
            console.warn("[Background persistence]", err);
          }
        });
      }

      const herMessageId = generateId();

      // ── Vision analysis branch (user uploaded a photo via +) ──
      if (image) {
        const visionPrompt = content || "Describe this image in detail.";
        try {
          setIsTyping(false);
          setIsStreaming(true);

          setMessages((prev) => [
            ...prev,
            {
              id: herMessageId,
              role: "assistant",
              content: pickRandom(LOCAL_VISION),
              timestamp: Date.now(),
              isPlaceholder: true,
            },
          ]);
          setForceScrollTrigger((n) => n + 1);

          const res = await authFetch(
            "/api/vision",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ image, prompt: visionPrompt }),
              signal: controller.signal,
            },
            accessTokenRef.current
          );

          if (!res.ok) {
            const errData = await res.json().catch(() => ({ error: "Failed to analyze image" }));
            throw new Error(errData.error || pickRandom(LOCAL_VISION_FAIL));
          }

          const data = await res.json();
          if (!data.message) throw new Error(pickRandom(LOCAL_VISION_FAIL));

          setMessages((prev) =>
            prev.map((m) =>
              m.id === herMessageId
                ? { ...m, content: data.message, isPlaceholder: false, timestamp: Date.now() }
                : m
            )
          );
          setForceScrollTrigger((n) => n + 1);

          const resolvedConvoId = await convoIdPromise;
          persistAssistantMessage(resolvedConvoId, userId, data.message, herMessageId, undefined, refreshConversations);
        } catch (err) {
          if (err instanceof DOMException && err.name === "AbortError") return;
          setError(err instanceof Error ? err.message : "something went wrong");
          setMessages((prev) => prev.filter((m) => m.id !== herMessageId));
        } finally {
          setIsTyping(false);
          setIsStreaming(false);
          sendingRef.current = false;
          if (abortRef.current === controller) abortRef.current = null;
        }
        return;
      }

      // ── Natural in-chat image generation branch (fire-and-forget) ──
      if (isImageRequest(content)) {
        const imagePrompt = extractImagePrompt(content);
        const route = routeImageType(detectExplicitImageType(content));

        setIsTyping(false);
        setMessages((prev) => [
          ...prev,
          {
            id: herMessageId,
            role: "assistant",
            content: pickRandom(LOCAL_IMAGE),
            timestamp: Date.now(),
            imageLoading: true,
          },
        ]);
        setForceScrollTrigger((n) => n + 1);

        sendingRef.current = false;
        setIsStreaming(false);
        if (abortRef.current === controller) abortRef.current = null;

        explicitImageAbortRef.current?.abort();
        const imgController = new AbortController();
        explicitImageAbortRef.current = imgController;

        (async () => {
          const startingConvoId = await convoIdPromise;
          const stillOnSameConversation = () => getActiveConversationId() === startingConvoId;
          try {
            if (imgController.signal.aborted) return;

            const res = await authFetch(
              "/api/imagine",
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  prompt: imagePrompt,
                  modelId: route.modelId,
                  mode: route.mode,
                  aspect_ratio: route.overrides.aspect_ratio,
                  steps: route.overrides.steps,
                  cfg_scale: route.overrides.cfg_scale,
                }),
                signal: imgController.signal,
              },
              accessTokenRef.current
            );

            if (imgController.signal.aborted || !stillOnSameConversation()) return;
            if (!res.ok) {
              const errData = await res.json().catch(() => ({ error: "Failed to generate image" }));
              throw new Error(errData.error || pickRandom(LOCAL_IMAGE_FAIL));
            }
            const data = await res.json();
            if (!data.image) throw new Error(pickRandom(LOCAL_IMAGE_FAIL));
            if (imgController.signal.aborted || !stillOnSameConversation()) return;

            const captionText = pickRandom(LOCAL_IMAGE_CAPTIONS);
            setMessages((prev) =>
              prev.map((m) =>
                m.id === herMessageId
                  ? { ...m, content: captionText, image: data.image, imageLoading: false, timestamp: Date.now() }
                  : m
              )
            );
            setForceScrollTrigger((n) => n + 1);

            persistAssistantMessage(startingConvoId, userId, captionText, herMessageId, data.image, refreshConversations);
          } catch (err) {
            if (err instanceof DOMException && err.name === "AbortError") return;
            if (!stillOnSameConversation()) return;
            setError(err instanceof Error ? err.message : "something went wrong");
            setMessages((prev) => prev.filter((m) => m.id !== herMessageId));
          } finally {
            if (explicitImageAbortRef.current === imgController) explicitImageAbortRef.current = null;
          }
        })();
        return;
      }

      // ── Text / Live Phone Call Streaming Branch ──
      const continuity = buildContinuity(updatedMessages);
      const continuityContext = buildContinuityBlock(continuity) ?? undefined;

      const currentRapport = computeRapportLevel({
        ...rapportStatsRef.current,
        currentMessageCount: userMsgCount,
      });
      setRapportLevel(currentRapport);

      const apiMessages = updatedMessages
        .filter((m) => !m.is_deleted)
        .map((m) => {
          const cleanContent = m.content.replace(/\s*\[user reacted to this: [^\]]*\]/g, "");
          const cleaned = { ...m, content: cleanContent };
          if (cleaned.replyTo && cleaned.role === "user") {
            const quotedLabel = cleaned.replyTo.role === "user" ? "the user" : "HER";
            const quotedSnippet =
              cleaned.replyTo.content.length > 120
                ? cleaned.replyTo.content.slice(0, 120).trimEnd() + "…"
                : cleaned.replyTo.content;
            return {
              ...cleaned,
              content: `[replying to ${quotedLabel}: "${quotedSnippet}"]\n${cleaned.content}`,
            };
          }
          return cleaned;
        });

      const recentReactions: string[] = [];
      for (const m of updatedMessages.slice(-10)) {
        if (!m.reactions) continue;
        const userEmojis = Object.entries(m.reactions)
          .filter(([, reactors]) => reactors.includes("user"))
          .map(([emoji]) => emoji);
        if (userEmojis.length > 0) {
          const label = m.role === "assistant" ? "your message" : "their own message";
          const snippet = m.content.length > 30 ? m.content.slice(0, 30).trimEnd() + "…" : m.content;
          recentReactions.push(`they reacted ${userEmojis.join("")} to ${label}: "${snippet}"`);
        }
      }
      const reactionContext =
        recentReactions.length > 0 ? `Recent emoji reactions: ${recentReactions.join("; ")}` : undefined;

      let responseModeInstruction: string | undefined;
      let antiRepetitionInstruction: string | undefined;

      if (isAuthenticated) {
        const patterns = analyzeInteractionPattern(updatedMessages);
        const timeSinceLast =
          updatedMessages.length >= 2
            ? Date.now() - updatedMessages[updatedMessages.length - 2].timestamp
            : 0;
        const modeResult = selectResponseMode({
          continuity,
          patterns,
          timeSinceLastMessage: timeSinceLast,
          isAuthenticated: true,
        });
        if (modeResult.instruction) responseModeInstruction = modeResult.instruction;

        const recentAssistant = updatedMessages
          .filter((m) => m.role === "assistant" && m.id !== "greeting")
          .slice(-8)
          .map((m) => m.content);
        const repetitionCheck = checkRepetition(recentAssistant);
        if (repetitionCheck.variationInstruction) {
          antiRepetitionInstruction = repetitionCheck.variationInstruction;
        }

        if (userMsgCount > 0 && userMsgCount % 10 === 0) {
          saveInteractionPattern(userId, patterns).catch(() => {});
        }
      }

      const voiceEmotionContext = activeEmotion
        ? `User spoke with voice: vocal nuance detected (${activeEmotion.summary}). Attune your tone, pacing, and presence naturally to meet them.`
        : voiceNoteMeta?.isVoiceNote
        ? `User sent a voice message. Reply warmly with emotional continuity.`
        : undefined;

      try {
        const res = await authFetch(
          "/api/chat?stream=true",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              messages: apiMessages,
              mode: "default",
              rapportLevel: currentRapport,
              memoryContext: memoryContext ?? undefined,
              continuityContext:
                [continuityContext, reactionContext, interactionContext, voiceEmotionContext]
                  .filter(Boolean)
                  .join("\n") || undefined,
              responseModeInstruction,
              antiRepetitionInstruction,
              userTimezone: detectUserTimezone(),
              callMode: isInCall,
            }),
            signal: controller.signal,
          },
          accessTokenRef.current
        );

        if (!res.ok || !res.body) {
          const errorText = await res.text().catch(() => "");
          throw new Error(errorText || "Failed to get a response");
        }

        setIsTyping(false);
        setIsStreaming(true);

        setMessages((prev) => [
          ...prev,
          { id: herMessageId, role: "assistant", content: "", timestamp: Date.now() },
        ]);
        setForceScrollTrigger((n) => n + 1);

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let fullText = "";
        let lastUiFlushAt = 0;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          const chunk = decoder.decode(value, { stream: true });
          fullText += chunk;

          // Always feed TTS synchronously on every token for minimum TTFA
          if (phoneCall.isCallOpenRef.current) {
            phoneCall.voicePlayerRef.current.feedChunk(chunk);
          }

          // P1 Render Throttle: When full-screen Phone Call Modal covers the chat window,
          // batch background ChatWindow updates (~120ms) to keep AudioAura & audio at 60fps.
          const now = performance.now();
          const hideChatUpdates = phoneCall.isCallOpenRef.current && !phoneCall.isCallMinimizedRef.current;
          if (!hideChatUpdates || now - lastUiFlushAt >= 120) {
            lastUiFlushAt = now;
            const textSoFar = fullText;
            setMessages((prev) =>
              prev.map((m) => (m.id === herMessageId ? { ...m, content: textSoFar } : m))
            );
          }
        }

        const trailing = decoder.decode();
        if (trailing) {
          fullText += trailing;
          if (phoneCall.isCallOpenRef.current) {
            phoneCall.voicePlayerRef.current.feedChunk(trailing);
          }
        }

        if (phoneCall.isCallOpenRef.current) {
          phoneCall.voicePlayerRef.current.finishFeeding();
          phoneCall.speechRecRef.current.clearTranscript();
        }

        if (!fullText) {
          throw new Error("wait something broke on my end — try that again?");
        }

        logPipelineStage("Client Stream Consumer (Chunk Assembly Complete)", fullText);

        setMessages((prev) =>
          prev.map((m) => (m.id === herMessageId ? { ...m, content: fullText, timestamp: Date.now() } : m))
        );
        setRetryContent(null);

        const resolvedConvoId = await convoIdPromise;
        persistAssistantMessage(resolvedConvoId, userId, fullText, herMessageId, undefined, refreshConversations);

        // Voice note audio reply
        if (voiceNoteMeta?.isVoiceNote) {
          (async () => {
            try {
              const ttsRes = await fetch("/api/tts", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ text: fullText, voice: SATYA_VOICE }),
              });
              if (ttsRes.ok) {
                const audioBlob = await ttsRes.blob();
                const fileReader = new FileReader();
                const audioUrl = await new Promise<string>((resolve) => {
                  fileReader.onloadend = () => resolve(fileReader.result as string);
                  fileReader.readAsDataURL(audioBlob);
                });
                const durationSec = Math.max(2, Math.round(fullText.split(/\s+/).length * 0.38));
                setMessages((prev) =>
                  prev.map((m) =>
                    m.id === herMessageId
                      ? { ...m, audioUrl, isVoiceNote: true, audioDuration: durationSec }
                      : m
                  )
                );
                if (resolvedConvoId) {
                  persistAssistantMessage(
                    resolvedConvoId,
                    userId,
                    fullText,
                    herMessageId,
                    undefined,
                    refreshConversations,
                    audioUrl,
                    durationSec,
                    true
                  );
                }
              }
            } catch (e) {
              console.warn("[HER Voice Note Reply Error]", e);
            }
          })();
        }

        if (!phoneCall.isCallOpenRef.current) {
          maybeHerReact(userMessage, fullText, handleReactionRef.current, accessTokenRef.current);
        }

        if (isAuthenticated && accessTokenRef.current) {
          const recentCtx = updatedMessages
            .slice(-6)
            .map((m) => `${m.role}: ${m.content.slice(0, 200)}`)
            .join("\n");

          authFetch(
            "/api/temporal",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                message: userMessage.content,
                conversationId: resolvedConvoId,
                recentContext: recentCtx,
                userTimezone: detectUserTimezone(),
                agentReply: fullText,
              }),
            },
            accessTokenRef.current
          ).catch(() => {});
        }

        if (userMsgCount === 2 || (userMsgCount > 2 && userMsgCount % 4 === 0)) {
          extractMemoryRef.current(updatedMessages);
        }

        const shouldExtractSignal =
          isAuthenticated &&
          accessTokenRef.current &&
          userMessage.content.trim().length >= 10 &&
          userMsgCount % 2 === 0;
        if (shouldExtractSignal) {
          const recentForSignal = updatedMessages.slice(-10).map((m) => ({ role: m.role, content: m.content }));
          authFetch(
            "/api/interaction/extract",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                userId,
                conversationId: resolvedConvoId,
                messageId: herMessageId,
                recentMessages: recentForSignal,
                latestUserMessage: userMessage.content,
                latestHerResponse: fullText,
              }),
            },
            accessTokenRef.current
          )
            .then((r) => r.json())
            .then((data) => {
              if (data?.stored) {
                const url =
                  `/api/interaction?userId=${encodeURIComponent(userId)}` +
                  (resolvedConvoId ? `&conversationId=${encodeURIComponent(resolvedConvoId)}` : "");
                authFetch(url, {}, accessTokenRef.current)
                  .then((r) => r.json())
                  .then((d) => {
                    if (typeof d?.interactionContext === "string" || d?.interactionContext === null) {
                      setInteractionContext(d.interactionContext);
                    }
                  })
                  .catch(() => {});
              }
            })
            .catch(() => {});
        }

        if (isAuthenticated && accessTokenRef.current) {
          authFetch(
            "/api/memory/feedback",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ userMessage: userMessage.content, assistantMessage: fullText }),
            },
            accessTokenRef.current
          ).catch(() => {});
        }

        autoImageAbortRef.current?.abort();
        if (!phoneCall.isCallOpenRef.current) {
          const autoImageController = new AbortController();
          autoImageAbortRef.current = autoImageController;
          maybeAutoGenerateImage(
            updatedMessages,
            userId,
            resolvedConvoId,
            accessTokenRef.current,
            setMessages,
            setForceScrollTrigger,
            refreshConversations,
            autoImageController.signal
          ).finally(() => {
            if (autoImageAbortRef.current === autoImageController) autoImageAbortRef.current = null;
          });
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setError(err instanceof Error ? err.message : "something went wrong");
        setRetryContent({
          content: userMessage.content,
          image: image ?? undefined,
          replyTo: currentReply ?? undefined,
          voiceNoteMeta,
          voiceEmotion: activeEmotion,
          existingUserMessage: userMessage,
        });
        setMessages((prev) => prev.filter((m) => m.id !== herMessageId));
      } finally {
        setIsTyping(false);
        setIsStreaming(false);
        sendingRef.current = false;
        if (abortRef.current === controller) abortRef.current = null;
      }
    },
    [activeConvoId, refreshConversations, memoryContext, interactionContext, replyingTo, LOCAL_IMAGE, isAuthenticated, phoneCall]
  );

  useEffect(() => {
    handleSendVoiceMessageRef.current = (text: string, emotion?: VoiceEmotion) => {
      if (!text.trim() || sendingRef.current) return;
      handleSend(text.trim(), undefined, undefined, emotion);
    };
  }, [handleSend]);

  const handleStopGenerating = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setIsTyping(false);
    setIsStreaming(false);
    sendingRef.current = false;
    setMessages((prev) => {
      const last = prev[prev.length - 1];
      if (last && last.role === "assistant" && (last.content.trim() === "" || last.isPlaceholder)) {
        return prev.slice(0, -1);
      }
      return prev;
    });
  }, []);

  const handleRetry = useCallback(() => {
    if (!retryContent || sendingRef.current) return;
    const { content, image, voiceNoteMeta, voiceEmotion, existingUserMessage } = retryContent;
    setError(null);
    setRetryContent(null);
    handleSend(content, image, voiceNoteMeta, voiceEmotion, existingUserMessage);
  }, [retryContent, handleSend]);

  const handleReply = useCallback((msg: Message) => {
    setReplyingTo({ id: msg.id, content: msg.content, role: msg.role });
  }, []);
  const cancelReply = useCallback(() => setReplyingTo(null), []);

  const handleReaction = useCallback((messageId: string, emoji: string, reactor: "user" | "her") => {
    setMessages((prev) => {
      const updated = prev.map((m) => {
        if (m.id !== messageId) return m;
        const reactions = { ...(m.reactions || {}) };
        const reactors = reactions[emoji] ? [...reactions[emoji]] : [];
        const idx = reactors.indexOf(reactor);
        if (idx >= 0) {
          reactors.splice(idx, 1);
          if (reactors.length === 0) delete reactions[emoji];
          else reactions[emoji] = reactors;
        } else {
          reactions[emoji] = [...reactors, reactor];
        }
        return { ...m, reactions: Object.keys(reactions).length > 0 ? reactions : undefined };
      });
      const msg = updated.find((m) => m.id === messageId);
      if (msg) saveReactionToSupabase(messageId, msg.reactions || {}).catch(() => {});
      return updated;
    });
  }, []);
  handleReactionRef.current = handleReaction;

  const handleEditMessage = useCallback(
    async (messageId: string, newContent: string) => {
      const msg = messagesRef.current.find((m) => m.id === messageId);
      if (!msg || msg.role !== "user" || msg.is_deleted) return;

      const previousContent = msg.content;
      const previousEditedAt = msg.edited_at;

      setMessages((prev) =>
        prev.map((m) =>
          m.id === messageId ? { ...m, content: newContent, edited_at: new Date().toISOString() } : m
        )
      );

      if (!isAuthenticated) return;

      const userId = await getEffectiveUserId();
      const result = await editMessageInDB(messageId, userId, newContent);
      if (!result.ok && result.reason !== "supabase not configured") {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === messageId ? { ...m, content: previousContent, edited_at: previousEditedAt } : m
          )
        );
      }
    },
    [isAuthenticated]
  );

  const handleDeleteMessage = useCallback(
    async (messageId: string) => {
      const msg = messagesRef.current.find((m) => m.id === messageId);
      if (!msg || msg.role !== "user" || msg.is_deleted) return;

      setMessages((prev) => prev.map((m) => (m.id === messageId ? { ...m, is_deleted: true } : m)));
      if (!isAuthenticated) return;

      const userId = await getEffectiveUserId();
      const result = await softDeleteMessageInDB(messageId, userId);
      if (!result.ok && result.reason !== "supabase not configured") {
        setMessages((prev) => prev.map((m) => (m.id === messageId ? { ...m, is_deleted: false } : m)));
      }
    },
    [isAuthenticated]
  );

  const handleClear = useCallback(() => {
    extractMemoryRef.current(messagesRef.current);

    abortRef.current?.abort();
    abortRef.current = null;
    autoImageAbortRef.current?.abort();
    autoImageAbortRef.current = null;
    explicitImageAbortRef.current?.abort();
    explicitImageAbortRef.current = null;
    phoneCall.voicePlayerRef.current.stopSpeaking();
    phoneCall.setSpeakingMessageId(null);
    clearSession();
    clearActiveConversationId();
    setActiveConvoId(null);

    const freshCopy = createSurfaceCopyBundle(rapportLevel);
    setSurfaceCopy(freshCopy);
    setMessages([createGreeting(freshCopy.greeting)]);
    setHasMoreMessages(false);
    setLoadingOlder(false);
    setError(null);
    setIsTyping(false);
    setIsStreaming(false);
    setRetryContent(null);
    setReplyingTo(null);
    sendingRef.current = false;
    setSessionKey((k) => k + 1);
  }, [rapportLevel, phoneCall]);

  const handleRenameConversation = useCallback(async (conversationId: string, title: string) => {
    const success = await updateConversationTitle(conversationId, title);
    if (success) {
      setConversations((prev) => prev.map((c) => (c.id === conversationId ? { ...c, title } : c)));
    }
    return success;
  }, []);

  const handleDeleteConversation = useCallback(
    async (conversationId: string) => {
      const success = await deleteConversation(conversationId);
      if (success) {
        setConversations((prev) => prev.filter((c) => c.id !== conversationId));
        clearConversationGreeting(conversationId);
        if (conversationId === activeConvoId) {
          clearSession();
          clearActiveConversationId();
          setActiveConvoId(null);
          const freshCopy = createSurfaceCopyBundle(rapportLevel);
          setSurfaceCopy(freshCopy);
          setMessages([createGreeting(freshCopy.greeting)]);
          setError(null);
        }
      }
      return success;
    },
    [activeConvoId, rapportLevel]
  );

  const handleImageDownload = useCallback((imageUrl: string) => {
    try {
      const link = document.createElement("a");
      link.href = imageUrl;
      link.download = `her-image-${Date.now()}.png`;
      link.click();
    } catch {
      console.warn("[HER] Download failed");
    }
  }, []);

  const dismissError = useCallback(() => setError(null), []);
  const openHistory = useCallback(() => setHistoryOpen(true), []);
  const closeHistory = useCallback(() => setHistoryOpen(false), []);
  const openAuth = useCallback(() => setAuthOpen(true), []);
  const closeAuth = useCallback(() => setAuthOpen(false), []);

  const isFreshGreetingOnly = !isTyping && messages.length === 1 && messages[0].id === "greeting";
  const combinedCallError = phoneCall.speechRec.errorMessage || phoneCall.voicePlayer.voiceError;

  return (
    <div className="animate-page-enter flex h-full flex-col overflow-hidden bg-her-bg">
      <ChatHeader
        onClear={handleClear}
        onHistoryOpen={openHistory}
        onSignInClick={openAuth}
        onEarbudOpen={phoneCall.toggleCall}
        isEarbudActive={phoneCall.isCallOpen}
        hasUnread={unreadIds.size > 0}
        accessToken={accessTokenRef.current}
      />

      <HistoryDrawer
        open={historyOpen}
        onClose={closeHistory}
        conversations={conversations}
        activeConversationId={activeConvoId}
        onSelectConversation={handleSelectConversation}
        onRenameConversation={handleRenameConversation}
        onDeleteConversation={handleDeleteConversation}
        isAuthenticated={isAuthenticated}
        loading={historyLoading}
        unreadIds={unreadIds}
        onSignInClick={openAuth}
        accessToken={accessTokenRef.current}
      />

      <AuthModal open={authOpen} onClose={closeAuth} />

      {loadingConvo && (
        <div
          className="absolute inset-0 z-30 flex items-center justify-center bg-her-bg/70 backdrop-blur-[2px]"
          role="status"
          aria-live="polite"
        >
          <div className="flex flex-col items-center gap-3">
            <div className="animate-presence-breathe h-2 w-2 rounded-full bg-her-accent/40" />
            <span className="sr-only">Loading conversation</span>
          </div>
        </div>
      )}

      <ChatWindow<Message>
        key={sessionKey}
        items={isFreshGreetingOnly ? [] : messages}
        itemKey={(m) => m.id}
        forceScrollTrigger={forceScrollTrigger}
        anchorToBottom={!isFreshGreetingOnly}
        onScrollNearTop={hasMoreMessages && !loadingOlder ? handleLoadOlder : undefined}
        renderItem={(msg, i) => {
          const isGeneratedImage = !!msg.image && msg.role === "assistant" && !msg.imageLoading;
          return (
            <MessageBubble
              message={msg}
              index={i}
              showTimestamp={!isStreaming && (i === 0 || i === messages.length - 1)}
              isStreaming={isStreaming && i === messages.length - 1 && msg.role === "assistant"}
              imageActions={isGeneratedImage ? { onDownload: handleImageDownload } : undefined}
              thinkingLabel={surfaceCopy.thinkingLabel}
              onReply={handleReply}
              onReaction={handleReaction}
              onEdit={handleEditMessage}
              onDelete={handleDeleteMessage}
              onSpeak={(text) => phoneCall.handleSpeakMessage(msg.id, text)}
              isSpeaking={phoneCall.speakingMessageId === msg.id && phoneCall.voicePlayer.isPlaying}
              isLoadingVoice={
                phoneCall.speakingMessageId === msg.id &&
                phoneCall.voicePlayer.isSynthesizing &&
                !phoneCall.voicePlayer.isPlaying
              }
              onStopSpeak={phoneCall.handleStopSpeak}
            />
          );
        }}
        header={
          <>
            {loadingOlder && (
              <div className="flex justify-center py-3" aria-live="polite">
                <div className="animate-presence-breathe h-1.5 w-1.5 rounded-full bg-her-accent/35" />
                <span className="sr-only">Loading older messages</span>
              </div>
            )}

            {isFreshGreetingOnly && (
              <EmptyState openingLine={messages[0]?.content || surfaceCopy.openingLine} />
            )}
          </>
        }
        footer={
          <>
            {isTyping && <TypingIndicator label={surfaceCopy.thinkingLabel} />}

            {error && (
              <div
                role="alert"
                aria-live="assertive"
                className="animate-fade-in mb-5 flex flex-col items-center gap-2 px-3 sm:px-0"
              >
                <button
                  onClick={dismissError}
                  aria-label="Dismiss error"
                  className="min-h-[44px] rounded-[18px] bg-her-accent/[0.05] px-5 py-3 text-[12px] leading-[1.5] text-her-accent/70 shadow-[0_1px_4px_rgba(180,140,110,0.04)] transition-colors duration-300 hover:bg-her-accent/[0.09] sm:px-6 sm:text-[13px]"
                >
                  {error}
                  <span className="ml-2.5 text-her-accent/25">✕</span>
                </button>
                {retryContent && (
                  <button
                    onClick={handleRetry}
                    aria-label="Retry sending message"
                    className="rounded-full border border-her-accent/15 px-4 py-1.5 text-[11px] tracking-[0.04em] text-her-accent/55 transition-all duration-200 hover:bg-her-accent/[0.06] hover:text-her-accent/75 active:scale-[0.96]"
                  >
                    try again
                  </button>
                )}
              </div>
            )}
          </>
        }
      />

      <ChatInput
        onSend={handleSend}
        isGenerating={isTyping || isStreaming}
        onStop={handleStopGenerating}
        replyingTo={replyingTo}
        onCancelReply={cancelReply}
      />

      <PhoneCallModal
        isOpen={phoneCall.isCallOpen}
        isMinimized={phoneCall.isCallMinimized}
        callDuration={phoneCall.callDuration}
        callStatus={phoneCall.callStatus}
        onMinimize={phoneCall.minimizeCall}
        onExpand={phoneCall.expandCall}
        onEndCall={phoneCall.endCall}
        isStreaming={isStreaming}
        isTyping={isTyping}
        isPlayingVoice={phoneCall.voicePlayer.isPlaying}
        isSynthesizingVoice={phoneCall.voicePlayer.isSynthesizing}
        currentVoiceSentence={phoneCall.voicePlayer.currentSentence}
        onInterrupt={phoneCall.interruptHerInCall}
        getVoiceBands={phoneCall.voicePlayer.getFrequencyBands}
        getMicBands={phoneCall.speechRec.getMicFrequencyBands}
        getMicVolume={phoneCall.speechRec.getMicVolume}
        isListening={phoneCall.speechRec.isListening}
        isUserSpeaking={phoneCall.speechRec.isUserSpeaking}
        isTranscribing={phoneCall.speechRec.isTranscribing}
        isMuted={phoneCall.isCallMuted}
        onToggleMute={phoneCall.toggleCallMute}
        userTranscript={phoneCall.speechRec.transcript}
        micPermission={phoneCall.speechRec.micPermission}
        errorMessage={combinedCallError}
        onRequestMicPermission={phoneCall.speechRec.requestMicPermission}
        startListening={phoneCall.speechRec.startListening}
        submitTranscript={phoneCall.speechRec.submitTranscript}
        unlockAudio={phoneCall.voicePlayer.unlockAudio}
      />
    </div>
  );
}
