"use client";

import { useState, useCallback, useRef, useEffect, useMemo } from "react";
import dynamic from "next/dynamic";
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
import { getCurrentSession } from "@/lib/auth";
import { logPipelineStage } from "@/lib/pipeline-logger";
import {
  appendUserMessageToHistory,
  appendAssistantPlaceholder,
  updateAssistantMessageContent,
  finalizeAbortedAssistantMessage,
  buildApiChatMessages,
  mergeIncomingDbMessages,
  ConversationIdCoordinator,
} from "@/lib/chat-turn-state";
import {
  recordCallChatServerHeaders,
  recordCallFirstToken,
} from "@/lib/call-latency-profiler";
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
import { useVisualViewport } from "@/hooks/useVisualViewport";
import { useNetworkStatus } from "@/hooks/useNetworkStatus";
import { triggerHaptic } from "@/lib/haptics";
import type { VoiceEmotion } from "@/lib/use-speech-recognition";
import ChatHeader from "@/components/chat/ChatHeader";
import ChatWindow from "@/components/chat/ChatWindow";
import MessageBubble from "@/components/chat/MessageBubble";
import ChatInput, { type VoiceNoteMeta } from "@/components/chat/ChatInput";
import TypingIndicator from "@/components/chat/TypingIndicator";
import EmptyState from "@/components/chat/EmptyState";

// Lazy-load heavy secondary overlays so initial mobile boot stays crisp & fast
const HistoryDrawer = dynamic(() => import("@/components/chat/HistoryDrawer"), { ssr: false });
const AuthModal = dynamic(() => import("@/components/AuthModal"), { ssr: false });
const PhoneCallModal = dynamic(() => import("@/components/chat/PhoneCallModal"), { ssr: false });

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

function dbMessageToUiMessage(dbMsg: DbMessage): Message & { clientMessageId?: string | null } {
  const cleanReactions = sanitizeReactions(dbMsg.reactions);
  return {
    id: dbMsg.id,
    role: dbMsg.role,
    content: dbMsg.content.replace(/\s*\[user reacted to this: [^\]]*\]/g, ""),
    timestamp: new Date(dbMsg.created_at).getTime(),
    ...(dbMsg.client_message_id ? { clientMessageId: dbMsg.client_message_id } : {}),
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
  useVisualViewport();
  const { isOnline, justReconnected } = useNetworkStatus();
  const { user, session, isAuthenticated, loading: authLoading } = useAuth();

  const accessTokenRef = useRef<string | null>(null);
  accessTokenRef.current = session?.access_token ?? null;
  const userIdRef = useRef<string | null>(null);
  userIdRef.current = user?.id ?? null;
  const isAuthenticatedRef = useRef<boolean>(false);
  isAuthenticatedRef.current = isAuthenticated;
  const authLoadingRef = useRef<boolean>(true);
  authLoadingRef.current = authLoading;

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
  const [historyMounted, setHistoryMounted] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [activeConvoId, setActiveConvoId] = useState<string | null>(null);
  const [loadingConvo, setLoadingConvo] = useState(false);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);

  const sendingRef = useRef(false);
  const pendingVoiceTurnRef = useRef<{ text: string; emotion?: VoiceEmotion } | null>(null);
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

  // Synchronous ref mirrors eliminate stale closures across rapid voice turns,
  // throttled call-mode UI updates, and async auth hydration.
  const messagesRef = useRef(messages);
  const memoryContextRef = useRef<string | null>(null);
  const interactionContextRef = useRef<string | null>(null);
  const convoCoordinatorRef = useRef(new ConversationIdCoordinator());
  const surfaceCopyRef = useRef(surfaceCopy);
  surfaceCopyRef.current = surfaceCopy;

  const commitMessages = useCallback(
    (updater: Message[] | ((prev: Message[]) => Message[])) => {
      const next =
        typeof updater === "function" ? updater(messagesRef.current) : updater;
      messagesRef.current = next;
      setMessages(next);
      return next;
    },
    []
  );

  const setMemoryContextSynced = useCallback((ctx: string | null) => {
    memoryContextRef.current = ctx;
  }, []);

  const setInteractionContextSynced = useCallback((ctx: string | null) => {
    interactionContextRef.current = ctx;
  }, []);

  const setActiveConvoIdSynced = useCallback((id: string | null) => {
    convoCoordinatorRef.current.setCurrent(id);
    setActiveConvoId(id);
  }, []);

  const extractMemoryRef = useRef<(msgs: Message[]) => void>(() => {});
  extractMemoryRef.current = (msgs: Message[]) => {
    extractAndRefreshMemories(
      msgs,
      accessTokenRef.current,
      setMemoryContextSynced,
      userIdRef.current
    );
  };

  const handleSendVoiceMessageRef = useRef<(text: string, emotion?: VoiceEmotion) => void>(() => {});
  const phoneCall = usePhoneCall({
    messagesRef,
    abortRef,
    onVoiceTranscript: (text, emotion) => handleSendVoiceMessageRef.current(text, emotion),
    onCallEnd: () => {
      extractMemoryRef.current(messagesRef.current);
    },
  });

  // Defer SW auto-reloads while on a live call or mid-reply
  useEffect(() => {
    setAppBusyForReload("chat-activity", phoneCall.isCallOpen || isTyping || isStreaming);
    return () => setAppBusyForReload("chat-activity", false);
  }, [phoneCall.isCallOpen, isTyping, isStreaming]);

  const handleReactionRef = useRef<(messageId: string, emoji: string, reactor: "user" | "her") => void>(() => {});

  // Load rapport stats + cross-conversation memory AFTER auth resolves (and reload on sign-in/out).
  // Waiting for !authLoading prevents racing AuthProvider with a null accessToken or guest device ID.
  useEffect(() => {
    if (authLoading) return;

    let cancelled = false;
    (async () => {
      try {
        const userId = user?.id ?? (await getEffectiveUserId());
        const token = session?.access_token ?? accessTokenRef.current;
        if (cancelled) return;

        // Ensure profile row exists for the resolved identity
        initPersistence().catch(() => {});

        // Reset stale cross-user memory state if user signed out
        if (!isAuthenticated) {
          setMemoryContextSynced(null);
          setInteractionContextSynced(null);
          rapportStatsRef.current = { totalConversations: 0, totalUserMessages: 0 };
        }

        const sourceMessages =
          messagesRef.current.length > 1
            ? messagesRef.current
            : (loadSession()?.messages ?? messagesRef.current);

        const initialCtx = sourceMessages
          .filter((m) => m.id !== "greeting")
          .slice(-4)
          .map((m) => m.content)
          .join(" ")
          .slice(0, 300);
        const ctxParam = initialCtx ? `&context=${encodeURIComponent(initialCtx)}` : "";

        const [stats, memRes] = await Promise.all([
          getUserRapportStats(userId).catch(() => ({ totalConversations: 0, totalUserMessages: 0 })),
          authFetch(`/api/memory?userId=${encodeURIComponent(userId)}${ctxParam}`, {}, token)
            .then((r) => (r.ok ? r.json() : { memoryContext: null }))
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
          commitMessages([createGreeting(freshCopy.greeting)]);
        }

        if (memRes?.memoryContext) {
          setMemoryContextSynced(memRes.memoryContext);
          debug("[HER] Memory loaded");
        } else if (stats.totalConversations >= 2) {
          const bfRes = await authFetch(
            "/api/memory/backfill",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ userId }),
            },
            token
          )
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null);
          if (cancelled) return;
          if (bfRes?.extracted > 0) {
            const refreshed = await authFetch(
              `/api/memory?userId=${encodeURIComponent(userId)}${ctxParam}`,
              {},
              token
            )
              .then((r) => (r.ok ? r.json() : null))
              .catch(() => null);
            if (!cancelled && refreshed?.memoryContext) {
              setMemoryContextSynced(refreshed.memoryContext);
            }
          }
        }
      } catch {}
    })();
    return () => {
      cancelled = true;
    };
  }, [
    authLoading,
    isAuthenticated,
    user?.id,
    session?.access_token,
    commitMessages,
    setMemoryContextSynced,
    setInteractionContextSynced,
  ]);

  // Load behavioral interaction signals per conversation once auth resolves
  useEffect(() => {
    if (authLoading) return;
    let cancelled = false;
    const token = session?.access_token ?? accessTokenRef.current;

    (async () => {
      try {
        const userId = user?.id ?? (await getEffectiveUserId());
        if (cancelled) return;
        const url =
          `/api/interaction?userId=${encodeURIComponent(userId)}` +
          (activeConvoId ? `&conversationId=${encodeURIComponent(activeConvoId)}` : "");
        const res = await authFetch(url, {}, token);
        if (!res.ok || cancelled) return;
        const data = await res.json();
        if (!cancelled && (typeof data?.interactionContext === "string" || data?.interactionContext === null)) {
          setInteractionContextSynced(data.interactionContext);
        }
      } catch {}
    })();

    return () => {
      cancelled = true;
    };
  }, [authLoading, isAuthenticated, user?.id, session?.access_token, activeConvoId, setInteractionContextSynced]);

  // Hydrate local session on mount
  useEffect(() => {
    const saved = loadSession();
    const freshCopy = createSurfaceCopyBundle(rapportLevel);
    setSurfaceCopy(freshCopy);
    if (saved && saved.messages.length > 0) {
      commitMessages(saved.messages);
    } else {
      commitMessages([createGreeting(freshCopy.greeting)]);
    }
    setHydrated(true);

    const storedConvoId = getActiveConversationId();
    if (storedConvoId) setActiveConvoIdSynced(storedConvoId);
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
      const uiMessages: Message[] = dbMessages.map((dbMsg) => {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { clientMessageId: _cid, ...uiMsg } = dbMessageToUiMessage(dbMsg);
        return uiMsg;
      });
      if (storedGreeting) {
        uiMessages.unshift(createGreeting(storedGreeting));
      }
      commitMessages(uiMessages);
      setHasMoreMessages(total > dbMessages.length);

      const convoCtx = uiMessages
        .filter((m) => m.id !== "greeting")
        .slice(-4)
        .map((m) => m.content)
        .join(" ")
        .slice(0, 300);
      if (convoCtx) {
        const uidPromise = userIdRef.current ? Promise.resolve(userIdRef.current) : getEffectiveUserId();
        uidPromise
          .then((uid) =>
            authFetch(
              `/api/memory?userId=${encodeURIComponent(uid)}&context=${encodeURIComponent(convoCtx)}`,
              {},
              accessTokenRef.current
            )
          )
          .then((r) => (r.ok ? r.json() : null))
          .then((d) => {
            if (d?.memoryContext) setMemoryContextSynced(d.memoryContext);
          })
          .catch(() => {});
      }
    } else {
      const greetingText = storedGreeting ?? surfaceCopyRef.current.greeting;
      commitMessages([createGreeting(greetingText)]);
      setHasMoreMessages(false);
    }

    setActiveConvoIdSynced(conversationId);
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
  }, [commitMessages, setActiveConvoIdSynced, setMemoryContextSynced]);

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

    const currentConvoId = convoCoordinatorRef.current.getCurrent() ?? activeConvoId;
    if (currentConvoId && !sendingRef.current && !loadingConvo) {
      const activeSummary = convos.find((c) => c.id === currentConvoId);
      const serverTs = activeSummary?.last_message_at ?? null;
      if (serverTs && activeConvoLastMessageAtRef.current && serverTs > activeConvoLastMessageAtRef.current) {
        activeConvoLastMessageAtRef.current = serverTs;
        const latestDb = await getConversationMessages(currentConvoId).catch(() => []);
        if (latestDb.length > 0 && getActiveConversationId() === currentConvoId) {
          const latestUi = latestDb.map(dbMessageToUiMessage);
          commitMessages((prev) => mergeIncomingDbMessages(prev, latestUi));
          markConversationSeen(currentConvoId);
        }
      } else if (serverTs && !activeConvoLastMessageAtRef.current) {
        activeConvoLastMessageAtRef.current = serverTs;
      }
    }
  }, [isAuthenticated, user?.id, activeConvoId, loadingConvo, commitMessages]);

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
        const olderUi = older.map((dbMsg) => {
          // eslint-disable-next-line @typescript-eslint/no-unused-vars
          const { clientMessageId: _cid, ...uiMsg } = dbMessageToUiMessage(dbMsg);
          return uiMsg;
        });
        const existingIds = new Set(current.map((m) => m.id));
        const fresh = olderUi.filter((m) => !existingIds.has(m.id));
        if (fresh.length > 0) commitMessages([...fresh, ...current]);
        if (older.length < MESSAGES_PAGE_SIZE) setHasMoreMessages(false);
      } else {
        setHasMoreMessages(false);
      }
    } catch {
      setError("couldn't load older messages — try scrolling again in a sec");
    } finally {
      setLoadingOlder(false);
    }
  }, [activeConvoId, loadingOlder, hasMoreMessages, commitMessages]);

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

      const updatedMessages: Message[] = appendUserMessageToHistory(
        messagesRef.current,
        userMessage,
        isRetry
      );
      if (!isRetry) {
        commitMessages(updatedMessages);
      }
      setIsTyping(true);
      setForceScrollTrigger((n) => n + 1);

      // Compute userMsgCount ONCE per turn
      const userMsgCount = updatedMessages.filter((m) => m.role === "user").length;

      // Resolve identity safely:
      // - Fast synchronous path when auth has already settled (0ms)
      // - If auth is still hydrating on cold boot, await getCurrentSession() so a
      //   signed-in user is NEVER downgraded to an anonymous device UUID or guest token.
      let userId = userIdRef.current;
      let accessToken = accessTokenRef.current;
      let authed = isAuthenticatedRef.current;

      if (!userId && authLoadingRef.current) {
        const liveSession = await getCurrentSession().catch(() => null);
        if (liveSession?.user?.id) {
          userId = liveSession.user.id;
          accessToken = liveSession.access_token ?? accessToken;
          authed = true;
          userIdRef.current = userId;
          accessTokenRef.current = accessToken;
          isAuthenticatedRef.current = true;
        }
      }
      const resolvedUserId = userId || getDeviceUserId();

      // Single-flight conversation ID resolution (parallel with LLM, zero duplicate convos)
      const existingConvoId = convoCoordinatorRef.current.getCurrent() ?? getActiveConversationId();
      if (existingConvoId && !convoCoordinatorRef.current.getCurrent()) {
        convoCoordinatorRef.current.setCurrent(existingConvoId);
      }

      const convoIdPromise: Promise<string | null> = isRetry
        ? Promise.resolve(existingConvoId)
        : existingConvoId
        ? (() => {
            maybeUpdateTitle(existingConvoId, userMsgCount, userMessage.content, setConversations);
            return Promise.resolve(existingConvoId);
          })()
        : convoCoordinatorRef.current.resolveOrCreate(() =>
            getOrCreateConversation(resolvedUserId, userMessage.content)
              .then((newId) => {
                if (newId) {
                  setActiveConvoIdSynced(newId);
                  setActiveConversationId(newId);
                  const currentGreeting = messagesRef.current[0];
                  if (currentGreeting?.id === "greeting" && currentGreeting.content) {
                    saveConversationGreeting(newId, currentGreeting.content);
                  }
                }
                return newId;
              })
              .catch(() => null)
          );

      // Non-blocking background persistence of user message (chained before assistant save
      // so Supabase created_at ordering is always user -> assistant even on fast Groq calls)
      const userSavePromise: Promise<void> = isRetry
        ? Promise.resolve()
        : convoIdPromise
            .then(async (resolvedConvoId) => {
              if (!resolvedConvoId) return;
              try {
                let userImageUrl: string | undefined = image || undefined;
                if (userImageUrl && isDataUrl(userImageUrl)) {
                  userImageUrl = await uploadDataUrlToStorage(resolvedUserId, userImageUrl);
                }
                let userAudioUrl: string | undefined = userMessage.audioUrl;
                if (userAudioUrl && isDataUrl(userAudioUrl)) {
                  userAudioUrl = await uploadAudioDataUrlToStorage(resolvedUserId, userAudioUrl);
                }
                await saveMessageToSupabase({
                  conversationId: resolvedConvoId,
                  userId: resolvedUserId,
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
                });
              } catch (err) {
                console.warn("[Background persistence]", err);
              }
            })
            .catch(() => {});

      const herMessageId = generateId();

      // ── Vision analysis branch (user uploaded a photo via +) ──
      if (image) {
        const visionPrompt = content || "Describe this image in detail.";
        try {
          setIsTyping(false);
          setIsStreaming(true);

          commitMessages((prev) =>
            appendAssistantPlaceholder(prev, herMessageId, Date.now(), {
              content: pickRandom(LOCAL_VISION),
              isPlaceholder: true,
            })
          );
          setForceScrollTrigger((n) => n + 1);

          const res = await authFetch(
            "/api/vision",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ image, prompt: visionPrompt }),
              signal: controller.signal,
            },
            accessToken
          );

          if (!res.ok) {
            const errData = await res.json().catch(() => ({ error: "Failed to analyze image" }));
            throw new Error(errData.error || pickRandom(LOCAL_VISION_FAIL));
          }

          const data = await res.json();
          if (!data.message) throw new Error(pickRandom(LOCAL_VISION_FAIL));

          commitMessages((prev) =>
            prev.map((m) =>
              m.id === herMessageId
                ? { ...m, content: data.message, isPlaceholder: false, timestamp: Date.now() }
                : m
            )
          );
          setForceScrollTrigger((n) => n + 1);

          const resolvedConvoId = await convoIdPromise;
          userSavePromise
            .then(() => {
              activeConvoLastMessageAtRef.current = new Date().toISOString();
              return persistAssistantMessage(
                resolvedConvoId,
                resolvedUserId,
                data.message,
                herMessageId,
                undefined,
                refreshConversations
              );
            })
            .catch(() => {});
        } catch (err) {
          if (err instanceof DOMException && err.name === "AbortError") {
            commitMessages((prev) => prev.filter((m) => m.id !== herMessageId));
            return;
          }
          setError(err instanceof Error ? err.message : "something went wrong");
          commitMessages((prev) => prev.filter((m) => m.id !== herMessageId));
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
        commitMessages((prev) =>
          appendAssistantPlaceholder(prev, herMessageId, Date.now(), {
            content: pickRandom(LOCAL_IMAGE),
            imageLoading: true,
          })
        );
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
              accessToken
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
            commitMessages((prev) =>
              prev.map((m) =>
                m.id === herMessageId
                  ? { ...m, content: captionText, image: data.image, imageLoading: false, timestamp: Date.now() }
                  : m
              )
            );
            setForceScrollTrigger((n) => n + 1);

            await userSavePromise;
            activeConvoLastMessageAtRef.current = new Date().toISOString();
            persistAssistantMessage(
              startingConvoId,
              resolvedUserId,
              captionText,
              herMessageId,
              data.image,
              refreshConversations
            );
          } catch (err) {
            if (err instanceof DOMException && err.name === "AbortError") return;
            if (!stillOnSameConversation()) return;
            setError(err instanceof Error ? err.message : "something went wrong");
            commitMessages((prev) => prev.filter((m) => m.id !== herMessageId));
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

      const apiMessages = buildApiChatMessages(updatedMessages);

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

      if (authed) {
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
          saveInteractionPattern(resolvedUserId, patterns).catch(() => {});
        }
      }

      const voiceEmotionContext = activeEmotion
        ? `User spoke with voice: vocal nuance detected (${activeEmotion.summary}). Attune your tone, pacing, and presence naturally to meet them.`
        : voiceNoteMeta?.isVoiceNote
        ? `User sent a voice message. Reply warmly with emotional continuity.`
        : undefined;

      let fullText = "";
      let assistantInserted = false;

      try {
        const chatFetchStart = performance.now();
        const res = await authFetch(
          "/api/chat?stream=true",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              messages: apiMessages,
              mode: "default",
              rapportLevel: currentRapport,
              memoryContext: memoryContextRef.current ?? undefined,
              continuityContext:
                [continuityContext, reactionContext, interactionContextRef.current, voiceEmotionContext]
                  .filter(Boolean)
                  .join("\n") || undefined,
              responseModeInstruction,
              antiRepetitionInstruction,
              userTimezone: detectUserTimezone(),
              callMode: isInCall,
            }),
            signal: controller.signal,
          },
          accessToken
        );

        if (!res.ok || !res.body) {
          const errorText = await res.text().catch(() => "");
          throw new Error(errorText || "Failed to get a response");
        }

        if (isInCall) {
          recordCallChatServerHeaders(res.headers, performance.now() - chatFetchStart);
        }

        setIsTyping(false);
        setIsStreaming(true);

        assistantInserted = true;
        commitMessages((prev) => appendAssistantPlaceholder(prev, herMessageId, Date.now()));
        setForceScrollTrigger((n) => n + 1);

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let lastUiFlushAt = 0;
        let sawFirstToken = false;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          const chunk = decoder.decode(value, { stream: true });
          if (!sawFirstToken && chunk.length > 0) {
            sawFirstToken = true;
            if (isInCall) recordCallFirstToken();
          }
          fullText += chunk;

          // Keep messagesRef.current synchronously up-to-date on every chunk (zero React render!)
          messagesRef.current = updateAssistantMessageContent(
            messagesRef.current,
            herMessageId,
            fullText
          );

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
            setMessages(messagesRef.current);
          }
        }

        const trailing = decoder.decode();
        if (trailing) {
          fullText += trailing;
          messagesRef.current = updateAssistantMessageContent(
            messagesRef.current,
            herMessageId,
            fullText
          );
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

        // Commit final assistant reply synchronously into BOTH messagesRef.current and React state
        // BEFORE unlocking sendingRef so rapid Turn N+1 always sees Turn N's full assistant reply.
        const finalMessages = commitMessages((prev) =>
          updateAssistantMessageContent(prev, herMessageId, fullText, Date.now())
        );
        setRetryContent(null);

        const resolvedConvoId = await convoIdPromise;
        // Persist assistant AFTER user message insert completes so DB ordering is always user -> assistant
        userSavePromise
          .then(() => {
            activeConvoLastMessageAtRef.current = new Date().toISOString();
            return persistAssistantMessage(
              resolvedConvoId,
              resolvedUserId,
              fullText,
              herMessageId,
              undefined,
              refreshConversations
            );
          })
          .catch(() => {});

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
                commitMessages((prev) =>
                  prev.map((m) =>
                    m.id === herMessageId
                      ? { ...m, audioUrl, isVoiceNote: true, audioDuration: durationSec }
                      : m
                  )
                );
                if (resolvedConvoId) {
                  await userSavePromise;
                  persistAssistantMessage(
                    resolvedConvoId,
                    resolvedUserId,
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
          maybeHerReact(userMessage, fullText, handleReactionRef.current, accessToken);
        }

        if (authed && accessToken) {
          const recentCtx = finalMessages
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
            accessToken
          ).catch(() => {});
        }

        if (userMsgCount === 2 || (userMsgCount > 2 && userMsgCount % 4 === 0)) {
          extractMemoryRef.current(finalMessages);
        }

        const shouldExtractSignal =
          authed &&
          accessToken &&
          userMessage.content.trim().length >= 10 &&
          userMsgCount % 2 === 0;
        if (shouldExtractSignal) {
          const recentForSignal = finalMessages.slice(-10).map((m) => ({ role: m.role, content: m.content }));
          authFetch(
            "/api/interaction/extract",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                userId: resolvedUserId,
                conversationId: resolvedConvoId,
                messageId: herMessageId,
                recentMessages: recentForSignal,
                latestUserMessage: userMessage.content,
                latestHerResponse: fullText,
              }),
            },
            accessToken
          )
            .then((r) => (r.ok ? r.json() : null))
            .then((data) => {
              if (data?.stored) {
                const url =
                  `/api/interaction?userId=${encodeURIComponent(resolvedUserId)}` +
                  (resolvedConvoId ? `&conversationId=${encodeURIComponent(resolvedConvoId)}` : "");
                authFetch(url, {}, accessToken)
                  .then((r) => (r.ok ? r.json() : null))
                  .then((d) => {
                    if (typeof d?.interactionContext === "string" || d?.interactionContext === null) {
                      setInteractionContextSynced(d.interactionContext);
                    }
                  })
                  .catch(() => {});
              }
            })
            .catch(() => {});
        }

        if (authed && accessToken) {
          authFetch(
            "/api/memory/feedback",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ userMessage: userMessage.content, assistantMessage: fullText }),
            },
            accessToken
          ).catch(() => {});
        }

        autoImageAbortRef.current?.abort();
        if (!phoneCall.isCallOpenRef.current) {
          const autoImageController = new AbortController();
          autoImageAbortRef.current = autoImageController;
          maybeAutoGenerateImage(
            finalMessages,
            resolvedUserId,
            resolvedConvoId,
            accessToken,
            (updater) => {
              commitMessages(updater);
            },
            setForceScrollTrigger,
            refreshConversations,
            autoImageController.signal
          ).finally(() => {
            if (autoImageAbortRef.current === autoImageController) autoImageAbortRef.current = null;
          });
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          // On barge-in or Stop Generating, commit any partial reply already spoken so
          // the next turn retains continuity, or cleanly remove an empty placeholder.
          if (assistantInserted) {
            const { messages: settled, committedText } = finalizeAbortedAssistantMessage(
              messagesRef.current,
              herMessageId,
              fullText
            );
            commitMessages(settled);
            if (committedText) {
              convoIdPromise
                .then(async (resolvedConvoId) => {
                  await userSavePromise;
                  activeConvoLastMessageAtRef.current = new Date().toISOString();
                  return persistAssistantMessage(
                    resolvedConvoId,
                    resolvedUserId,
                    committedText,
                    herMessageId,
                    undefined,
                    refreshConversations
                  );
                })
                .catch(() => {});
            }
          }
          return;
        }
        setError(err instanceof Error ? err.message : "something went wrong");
        setRetryContent({
          content: userMessage.content,
          image: image ?? undefined,
          replyTo: currentReply ?? undefined,
          voiceNoteMeta,
          voiceEmotion: activeEmotion,
          existingUserMessage: userMessage,
        });
        if (assistantInserted) {
          commitMessages((prev) => prev.filter((m) => m.id !== herMessageId));
        }
      } finally {
        setIsTyping(false);
        setIsStreaming(false);
        sendingRef.current = false;
        if (abortRef.current === controller) abortRef.current = null;

        // If a barge-in voice transcript arrived right as the aborted turn was unwinding,
        // flush it immediately so the user's spoken turn is never silently dropped.
        const queuedVoice = pendingVoiceTurnRef.current;
        if (queuedVoice) {
          pendingVoiceTurnRef.current = null;
          queueMicrotask(() => {
            handleSendVoiceMessageRef.current(queuedVoice.text, queuedVoice.emotion);
          });
        }
      }
    },
    [
      commitMessages,
      setActiveConvoIdSynced,
      setInteractionContextSynced,
      refreshConversations,
      replyingTo,
      LOCAL_IMAGE,
      phoneCall,
    ]
  );

  useEffect(() => {
    handleSendVoiceMessageRef.current = (text: string, emotion?: VoiceEmotion) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      if (sendingRef.current) {
        // Queue the latest voice utterance and abort any in-flight stream so barge-in never drops a turn
        pendingVoiceTurnRef.current = { text: trimmed, emotion };
        abortRef.current?.abort();
        return;
      }
      handleSend(trimmed, undefined, undefined, emotion);
    };
  }, [handleSend]);

  const handleStopGenerating = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setIsTyping(false);
    setIsStreaming(false);
    sendingRef.current = false;
    commitMessages((prev) => {
      const last = prev[prev.length - 1];
      if (last && last.role === "assistant" && (last.content.trim() === "" || last.isPlaceholder)) {
        return prev.slice(0, -1);
      }
      return prev;
    });
  }, [commitMessages]);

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
    commitMessages((prev) => {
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
  }, [commitMessages]);
  handleReactionRef.current = handleReaction;

  const handleEditMessage = useCallback(
    async (messageId: string, newContent: string) => {
      const msg = messagesRef.current.find((m) => m.id === messageId);
      if (!msg || msg.role !== "user" || msg.is_deleted) return;

      const previousContent = msg.content;
      const previousEditedAt = msg.edited_at;

      commitMessages((prev) =>
        prev.map((m) =>
          m.id === messageId ? { ...m, content: newContent, edited_at: new Date().toISOString() } : m
        )
      );

      if (!isAuthenticated) return;

      const userId = await getEffectiveUserId();
      const result = await editMessageInDB(messageId, userId, newContent);
      if (!result.ok && result.reason !== "supabase not configured") {
        commitMessages((prev) =>
          prev.map((m) =>
            m.id === messageId ? { ...m, content: previousContent, edited_at: previousEditedAt } : m
          )
        );
      }
    },
    [isAuthenticated, commitMessages]
  );

  const handleDeleteMessage = useCallback(
    async (messageId: string) => {
      const msg = messagesRef.current.find((m) => m.id === messageId);
      if (!msg || msg.role !== "user" || msg.is_deleted) return;

      commitMessages((prev) => prev.map((m) => (m.id === messageId ? { ...m, is_deleted: true } : m)));
      if (!isAuthenticated) return;

      const userId = await getEffectiveUserId();
      const result = await softDeleteMessageInDB(messageId, userId);
      if (!result.ok && result.reason !== "supabase not configured") {
        commitMessages((prev) => prev.map((m) => (m.id === messageId ? { ...m, is_deleted: false } : m)));
      }
    },
    [isAuthenticated, commitMessages]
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
    convoCoordinatorRef.current.reset();
    setActiveConvoId(null);
    activeConvoLastMessageAtRef.current = null;

    const freshCopy = createSurfaceCopyBundle(rapportLevel);
    setSurfaceCopy(freshCopy);
    commitMessages([createGreeting(freshCopy.greeting)]);
    setHasMoreMessages(false);
    setLoadingOlder(false);
    setError(null);
    setIsTyping(false);
    setIsStreaming(false);
    setRetryContent(null);
    setReplyingTo(null);
    sendingRef.current = false;
    setSessionKey((k) => k + 1);
  }, [rapportLevel, phoneCall, commitMessages]);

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
          convoCoordinatorRef.current.reset();
          setActiveConvoId(null);
          activeConvoLastMessageAtRef.current = null;
          const freshCopy = createSurfaceCopyBundle(rapportLevel);
          setSurfaceCopy(freshCopy);
          commitMessages([createGreeting(freshCopy.greeting)]);
          setError(null);
        }
      }
      return success;
    },
    [activeConvoId, rapportLevel, commitMessages]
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
  const openHistory = useCallback(() => {
    setHistoryMounted(true);
    setHistoryOpen(true);
  }, []);
  const closeHistory = useCallback(() => setHistoryOpen(false), []);
  const openAuth = useCallback(() => setAuthOpen(true), []);
  const closeAuth = useCallback(() => setAuthOpen(false), []);
  const handleToggleCall = useCallback(() => {
    triggerHaptic("medium");
    phoneCall.toggleCall();
  }, [phoneCall]);

  const isFreshGreetingOnly = !isTyping && messages.length === 1 && messages[0].id === "greeting";
  const combinedCallError = phoneCall.speechRec.errorMessage || phoneCall.voicePlayer.voiceError;

  return (
    <div className="her-app-shell animate-page-enter flex flex-col overflow-hidden bg-her-bg">
      <ChatHeader
        onClear={handleClear}
        onHistoryOpen={openHistory}
        onSignInClick={openAuth}
        onEarbudOpen={handleToggleCall}
        isEarbudActive={phoneCall.isCallOpen}
        hasUnread={unreadIds.size > 0}
        accessToken={accessTokenRef.current}
      />

      {/* Non-intrusive connectivity banner for mobile PWA offline/reconnect states */}
      {(!isOnline || justReconnected) && (
        <div
          role="status"
          aria-live="polite"
          className={`animate-fade-in mx-auto mb-1 flex shrink-0 items-center justify-center gap-2 rounded-full border px-3.5 py-1 text-[11px] tracking-[0.04em] transition-colors ${
            !isOnline
              ? "border-her-accent/25 bg-her-accent/[0.08] text-her-accent"
              : "border-her-border/40 bg-her-surface/80 text-her-text-muted/80"
          }`}
        >
          <span
            aria-hidden="true"
            className={`h-1.5 w-1.5 rounded-full ${
              !isOnline ? "bg-her-accent animate-soft-pulse" : "bg-emerald-600/70"
            }`}
          />
          <span>
            {!isOnline
              ? "you're offline — reconnect to talk with satya"
              : "back online"}
          </span>
        </div>
      )}

      {historyMounted && (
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
      )}

      {authOpen && <AuthModal open={authOpen} onClose={closeAuth} />}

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
        accessToken={accessTokenRef.current}
      />

      {phoneCall.isCallOpen && (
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
          isEarShieldActive={phoneCall.isEarShieldActive}
          onToggleEarShield={phoneCall.toggleEarShield}
          onDisableEarShield={phoneCall.disableEarShield}
          userTranscript={phoneCall.speechRec.transcript}
          micPermission={phoneCall.speechRec.micPermission}
          errorMessage={combinedCallError}
          onRequestMicPermission={phoneCall.speechRec.requestMicPermission}
          startListening={phoneCall.speechRec.startListening}
          submitTranscript={phoneCall.speechRec.submitTranscript}
          unlockAudio={phoneCall.voicePlayer.unlockAudio}
        />
      )}
    </div>
  );
}
