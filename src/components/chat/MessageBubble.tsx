import { Message } from "@/lib/types";
import { isTouchDevice } from "@/lib/utils";
import { memo, useState, useRef, useCallback, useEffect, type TouchEvent as ReactTouchEvent, type ReactNode } from "react";
import { logPipelineStage } from "@/lib/pipeline-logger";
import { parseMarkdownBlocks, type InlineToken } from "@/lib/markdown";
import VoiceNotePlayer from "./VoiceNotePlayer";

/**
 * MessageBubble — A single message in the conversation.
 * User messages: warm terracotta tint, aligned right.
 * HER messages: creamy neutral, aligned left with subtle label.
 * Feels like handwritten notes exchanged between two people.
 *
 * Reply gesture:
 *  • Mobile — swipe right on any message (WhatsApp-style)
 *  • Desktop — hover to reveal a "reply" button below the bubble
 *
 * Edit / Delete gesture (user messages only):
 *  • Mobile — long-press → unified action sheet (React | Copy | Edit | Delete)
 *  • Desktop — hover → inline action bar below bubble
 *
 * The emoji tray for reactions remains exactly as before; on mobile it is
 * reached via "React" in the action sheet rather than directly from long-press.
 * This keeps the gesture surface conflict-free:
 *   tap           → normal interaction
 *   swipe right   → reply (unchanged)
 *   long-press    → action sheet
 *   reaction tap  → instant toggle (from pill or from emoji tray)
 */

/** Swipe threshold in px — past this triggers reply */
const SWIPE_THRESHOLD = 60;
/** Max visual slide distance */
const SWIPE_MAX = 80;

interface MessageBubbleProps {
  message: Message;
  showTimestamp?: boolean;
  index?: number;
  /** True when this message is actively being streamed */
  isStreaming?: boolean;
  /** Image action callbacks — only for messages with generated images */
  imageActions?: {
    onDownload?: (imageUrl: string) => void;
    onCopyPrompt?: () => void;
    onReusePrompt?: () => void;
    onUseAsEditSource?: (imageUrl: string) => void;
  };
  /** Dynamic thinking state label from surface copy bundle */
  thinkingLabel?: string;
  /** Called when user wants to reply to this message */
  onReply?: (message: Message) => void;
  /** Called when user reacts to a message with an emoji */
  onReaction?: (messageId: string, emoji: string, reactor: "user" | "her") => void;
  /** Called when user edits their own message — only applies to role="user" */
  onEdit?: (messageId: string, newContent: string) => void;
  /** Called when user soft-deletes their own message — only applies to role="user" */
  onDelete?: (messageId: string) => void;
  /** Called to speak/play this message using Satya's neural voice */
  onSpeak?: (text: string) => void;
  /** Whether this message is currently being spoken/played */
  isSpeaking?: boolean;
  /** Whether audio is currently loading/synthesizing for this message */
  isLoadingVoice?: boolean;
  /** Called to stop playback */
  onStopSpeak?: () => void;
}

/** Truncate text for quote preview */
function truncateQuote(text: string, max = 80): string {
  if (text.length <= max) return text;
  return text.slice(0, max).trimEnd() + "…";
}

/** Curated emoji set — small, expressive, fits the vibe */
const REACTION_EMOJIS = ["❤️", "😂", "😮", "😢", "🔥", "👏"];

/** Render tokenized inline markdown safely */
function renderInlineTokens(tokens: InlineToken[]): ReactNode[] {
  return tokens.map((token, idx) => {
    switch (token.type) {
      case "bold":
        return (
          <strong key={idx} className="font-semibold text-her-text">
            {token.text}
          </strong>
        );
      case "italic":
        return (
          <em key={idx} className="italic text-her-text/90">
            {token.text}
          </em>
        );
      case "code":
        return (
          <code
            key={idx}
            className="rounded-md bg-her-text/[0.06] px-1.5 py-0.5 font-mono text-[0.86em] text-her-text/90"
          >
            {token.text}
          </code>
        );
      case "link":
        return (
          <a
            key={idx}
            href={token.href}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            className="underline decoration-her-accent/45 underline-offset-2 text-her-accent hover:decoration-her-accent transition-colors"
          >
            {token.label}
          </a>
        );
      case "voice-tag":
        return (
          <span
            key={idx}
            className="inline-flex items-center rounded-full bg-her-accent/[0.08] px-1.5 py-0.5 text-[10px] font-medium text-her-accent/80 mx-0.5 align-baseline select-none"
          >
            {token.tag}
          </span>
        );
      default:
        return <span key={idx}>{token.text}</span>;
    }
  });
}

/** Long-press duration in ms to trigger emoji tray on mobile */
const LONG_PRESS_MS = 400;

function MessageBubbleInner({
  message,
  showTimestamp = false,
  index = 0,
  isStreaming = false,
  imageActions,
  thinkingLabel,
  onReply,
  onReaction,
  onEdit,
  onDelete,
  onSpeak,
  isSpeaking = false,
  isLoadingVoice = false,
  onStopSpeak,
}: MessageBubbleProps) {
  const isUser = message.role === "user";
  const isDeleted = !!message.is_deleted;
  const hasImage = !!message.image;
  const hasText = message.content.length > 0 && message.content !== "(shared a photo)";
  const isShort = !hasImage && message.content.length <= 40;
  const isLong = !hasImage && message.content.length > 600;
  const isEmptyStreaming = isStreaming && !hasImage && message.content.length === 0;
  const isThinkingState = isEmptyStreaming || !!message.isPlaceholder;
  const isImageLoading = !!message.imageLoading;
  const isGeneratedImage = hasImage && !isUser;
  const showActions = isGeneratedImage && !isImageLoading && imageActions;
  const hasReplyTo = !!message.replyTo;
  const canReply = !!onReply && !isStreaming && !isThinkingState && !isImageLoading && !isDeleted;
  const canReact = !!onReaction && !isStreaming && !isThinkingState && !isImageLoading && !isDeleted;
  const canEdit = isUser && !isStreaming && !isDeleted && !!onEdit;
  const canDelete = isUser && !isStreaming && !isDeleted && !!onDelete;

  const [copied, setCopied] = useState(false);
  const [showReplyBtn, setShowReplyBtn] = useState(false);
  const [showEmojiTray, setShowEmojiTray] = useState(false);
  // Desktop hover action bar for user messages
  const [showActionBar, setShowActionBar] = useState(false);
  // Inline edit state
  const [isEditing, setIsEditing] = useState(false);
  const [editContent, setEditContent] = useState(message.content);
  const editTextareaRef = useRef<HTMLTextAreaElement>(null);

  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const emojiHideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressFired = useRef(false);

  // Clean up timers on unmount to avoid stray state updates
  useEffect(() => {
    return () => {
      if (hideTimer.current) clearTimeout(hideTimer.current);
      if (emojiHideTimer.current) clearTimeout(emojiHideTimer.current);
      if (longPressTimer.current) clearTimeout(longPressTimer.current);
    };
  }, []);

  // Close emoji tray if streaming starts (prevents ghost tray during rapid state changes)
  if (isStreaming && showEmojiTray) {
    setShowEmojiTray(false);
  }

  useEffect(() => {
    if (!isUser && !isStreaming && message.content && process.env.NODE_ENV === "development") {
      logPipelineStage("Rendered Message (React UI)", message.content);
    }
  }, [isUser, isStreaming, message.content]);

  // ── Swipe-to-reply state (touch only) ──
  const [swipeX, setSwipeX] = useState(0);
  const [isSwiping, setIsSwiping] = useState(false);
  const touchStartRef = useRef<{ x: number; y: number; time: number } | null>(null);
  const swipeLockedRef = useRef<"horizontal" | "vertical" | null>(null);
  const swipeTriggeredRef = useRef(false);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const emojiInputRef = useRef<HTMLInputElement>(null);

  const time = new Date(message.timestamp).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });

  /** Show hover actions on desktop — action bar for user messages, emoji+reply for HER */
  const revealReply = useCallback(() => {
    if (isTouchDevice()) return;

    if (isUser) {
      // User messages: show the unified action bar (edit / delete / copy / react)
      setShowActionBar(true);
      if (hideTimer.current) clearTimeout(hideTimer.current);
      hideTimer.current = setTimeout(() => setShowActionBar(false), 3000);
    } else {
      // HER messages: keep the original reply + emoji tray behaviour
      if (canReply) {
        setShowReplyBtn(true);
        if (hideTimer.current) clearTimeout(hideTimer.current);
        hideTimer.current = setTimeout(() => setShowReplyBtn(false), 3000);
      }
      if (canReact) {
        setShowEmojiTray(true);
        if (emojiHideTimer.current) clearTimeout(emojiHideTimer.current);
        emojiHideTimer.current = setTimeout(() => setShowEmojiTray(false), 3000);
      }
    }
  }, [isUser, canReply, canReact]);

  /** Hide desktop actions on mouse leave */
  const hideDesktopActions = useCallback(() => {
    if (isTouchDevice()) return;
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => {
      setShowReplyBtn(false);
      setShowActionBar(false);
    }, 600);
    if (emojiHideTimer.current) clearTimeout(emojiHideTimer.current);
    emojiHideTimer.current = setTimeout(() => setShowEmojiTray(false), 600);
  }, []);

  /** Handle an emoji tap — toggle reaction and close tray */
  const handleEmojiPick = useCallback((emoji: string) => {
    if (!onReaction) return;
    onReaction(message.id, emoji, "user");
    setShowEmojiTray(false);
    // Light haptic on mobile
    if (isTouchDevice() && navigator.vibrate) navigator.vibrate(8);
  }, [onReaction, message.id]);

  /** Open the native emoji keyboard via hidden input */
  const openCustomEmoji = useCallback(() => {
    emojiInputRef.current?.focus();
  }, []);

  /** Copy the message text to clipboard */
  const handleCopyText = useCallback(() => {
    if (!message.content || message.content === "(shared a photo)") return;
    navigator.clipboard?.writeText(message.content).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
    if (isTouchDevice() && navigator.vibrate) navigator.vibrate(8);
  }, [message.content]);

  /** Save an in-progress edit */
  const handleEditSave = useCallback(() => {
    const trimmed = editContent.trim();
    if (!trimmed || trimmed === message.content) {
      setIsEditing(false);
      setEditContent(message.content);
      return;
    }
    onEdit?.(message.id, trimmed);
    setIsEditing(false);
  }, [editContent, message.content, message.id, onEdit]);

  /** Cancel an in-progress edit */
  const handleEditCancel = useCallback(() => {
    setIsEditing(false);
    setEditContent(message.content);
  }, [message.content]);

  /** Handle custom emoji typed/picked from native keyboard */
  const handleCustomEmojiInput = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    if (!val) return;
    // Extract the first emoji (grapheme cluster) from whatever was typed
    const segments = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(val)];
    const firstChar = segments[0]?.segment;
    if (firstChar) {
      // Check it's actually an emoji (not a regular letter/number)
      const emojiRegex = /\p{Emoji_Presentation}|\p{Extended_Pictographic}/u;
      if (emojiRegex.test(firstChar)) {
        handleEmojiPick(firstChar);
      }
    }
    // Always clear the input
    e.target.value = "";
    emojiInputRef.current?.blur();
  }, [handleEmojiPick]);

  /** Scroll to the quoted message */
  const scrollToQuoted = useCallback(() => {
    if (!message.replyTo) return;
    const el = document.getElementById(`msg-${message.replyTo.id}`);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.classList.add("reply-highlight");
      setTimeout(() => el.classList.remove("reply-highlight"), 1200);
    }
  }, [message.replyTo]);

  // ── Touch handlers for swipe-to-reply ──

  const handleTouchStart = useCallback((e: ReactTouchEvent) => {
    const touch = e.touches[0];
    touchStartRef.current = { x: touch.clientX, y: touch.clientY, time: Date.now() };
    swipeLockedRef.current = null;
    swipeTriggeredRef.current = false;
    longPressFired.current = false;

    // Don't start long-press emoji timer if the user is touching selectable text.
    // This lets the native text selection / copy menu work normally.
    const target = e.target as HTMLElement;
    const isTextContent = target.closest(".msg-text-selectable") !== null;

    // Long-press → full emoji tray (mobile). Covers all messages.
    if ((canReact || canEdit || canDelete) && !isTextContent) {
      if (longPressTimer.current) clearTimeout(longPressTimer.current);
      longPressTimer.current = setTimeout(() => {
        longPressFired.current = true;
        setShowEmojiTray(true);
        // Haptic feedback
        if (navigator.vibrate) navigator.vibrate(15);
      }, LONG_PRESS_MS);
    }
  }, [canReact, canEdit, canDelete]);

  const handleTouchMove = useCallback((e: ReactTouchEvent) => {
    if (!touchStartRef.current) return;
    const touch = e.touches[0];
    const dx = touch.clientX - touchStartRef.current.x;
    const dy = touch.clientY - touchStartRef.current.y;

    // Cancel long-press if finger moved significantly
    if (Math.abs(dx) > 10 || Math.abs(dy) > 10) {
      if (longPressTimer.current) { clearTimeout(longPressTimer.current); longPressTimer.current = null; }
    }

    // If long-press already fired (emoji tray open), don't do swipe
    if (longPressFired.current) return;
    if (!canReply) return;

    // Determine direction lock on first significant movement
    if (!swipeLockedRef.current) {
      const absDx = Math.abs(dx);
      const absDy = Math.abs(dy);
      if (absDx < 8 && absDy < 8) return; // still in dead zone
      swipeLockedRef.current = absDx > absDy ? "horizontal" : "vertical";
    }

    // If scrolling vertically, bail out
    if (swipeLockedRef.current === "vertical") return;

    // Only allow swipe right (positive dx)
    if (dx <= 0) {
      setSwipeX(0);
      setIsSwiping(false);
      return;
    }

    // Clamp and apply rubber-band feel past max
    const clamped = dx > SWIPE_MAX
      ? SWIPE_MAX + (dx - SWIPE_MAX) * 0.2
      : dx;

    setSwipeX(clamped);
    setIsSwiping(true);

    // Haptic-like: mark as triggered when crossing threshold
    if (dx >= SWIPE_THRESHOLD && !swipeTriggeredRef.current) {
      swipeTriggeredRef.current = true;
      // Light vibration on supported devices
      if (navigator.vibrate) navigator.vibrate(10);
    }
    if (dx < SWIPE_THRESHOLD) {
      swipeTriggeredRef.current = false;
    }
  }, [canReply]);

  const handleTouchEnd = useCallback(() => {
    // Cancel long-press timer
    if (longPressTimer.current) { clearTimeout(longPressTimer.current); longPressTimer.current = null; }

    if (!touchStartRef.current) return;

    // If long-press opened the emoji tray, don't do swipe action
    if (longPressFired.current) {
      touchStartRef.current = null;
      return;
    }

    // If we crossed the threshold, fire reply
    if (swipeTriggeredRef.current && onReply) {
      onReply(message);
    }

    // Animate back to 0
    setIsSwiping(false);
    setSwipeX(0);
    touchStartRef.current = null;
    swipeLockedRef.current = null;
    swipeTriggeredRef.current = false;
  }, [onReply, message]);

  /** Reply icon opacity — fades in as you swipe, full at threshold */
  const replyIconOpacity = Math.min(swipeX / SWIPE_THRESHOLD, 1);
  /** Reply icon scale — grows as you approach threshold */
  const replyIconScale = 0.5 + Math.min(swipeX / SWIPE_THRESHOLD, 1) * 0.5;

  // ── Tombstone — soft-deleted messages ──────────────────────
  if (isDeleted) {
    return (
      <div
        id={`msg-${message.id}`}
        className={`group/msg relative mb-5 flex flex-col sm:mb-6 ${isUser ? "items-end" : "items-start"}`}
      >
        <div className={`rounded-[20px] px-[18px] py-[10px] ${
          isUser ? "bg-her-user-bubble/20" : "bg-her-ai-bubble/25"
        } max-w-[75%] sm:max-w-[65%]`}>
          <span className="text-[12px] italic tracking-[0.02em] text-her-text-muted/28">
            message deleted
          </span>
        </div>
      </div>
    );
  }

  return (
    <div
      id={`msg-${message.id}`}
      className={`group/msg relative mb-5 flex flex-col sm:mb-6 ${
        isUser ? "animate-message-in items-end" : "animate-assistant-in items-start"
      }`}
      style={{ animationDelay: `${Math.min(index * 30, 150)}ms`, animationFillMode: "backwards", touchAction: "pan-y" }}
      onMouseEnter={revealReply}
      onMouseLeave={hideDesktopActions}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
    >
      {/* Swipe reply icon — peeks from left edge during swipe gesture */}
      {isSwiping && swipeX > 5 && (
        <div
          className="pointer-events-none absolute left-0 top-1/2 z-10 flex -translate-y-1/2 items-center justify-center"
          style={{
            opacity: replyIconOpacity,
            transform: `translateY(-50%) scale(${replyIconScale})`,
          }}
        >
          <div className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors duration-100 ${
            swipeX >= SWIPE_THRESHOLD ? "bg-her-accent/20 text-her-accent/70" : "bg-her-surface/80 text-her-text-muted/40"
          }`}>
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" className="h-4 w-4 -scale-x-100">
              <path d="M1.75 1.002a.75.75 0 1 0 0 1.5h6.5a3.75 3.75 0 0 1 0 7.5h-3.44l1.72-1.72a.75.75 0 0 0-1.06-1.06l-3 3a.75.75 0 0 0 0 1.06l3 3a.75.75 0 1 0 1.06-1.06l-1.72-1.72h3.44a5.25 5.25 0 0 0 0-10.5h-6.5Z" />
            </svg>
          </div>
        </div>
      )}

      {/* Swipeable content wrapper */}
      <div
        ref={bubbleRef}
        className="flex w-full flex-col"
        style={{
          transform: swipeX > 0 ? `translateX(${swipeX}px)` : undefined,
          transition: isSwiping ? "none" : "transform 0.3s cubic-bezier(0.2, 0, 0, 1)",
          ...(isUser ? { alignItems: "flex-end" } : { alignItems: "flex-start" }),
        }}
      >
      {/* Sender label — only for Satya */}
      {!isUser && (
        <span className="mb-1.5 ml-0.5 text-[9.5px] font-medium tracking-[0.18em] uppercase text-her-accent/55 sm:text-[10px]">
          satya
        </span>
      )}

      {/* Bubble */}
      <div
        className={`message-content rounded-[20px] sm:rounded-[22px] ${
          isImageLoading && !hasImage
            ? "max-w-[80%] overflow-hidden p-1.5 sm:max-w-[70%] sm:p-2 md:max-w-[55%]"
            : hasImage && !hasText
            ? "max-w-[75%] overflow-hidden p-1.5 sm:max-w-[65%] sm:p-2 md:max-w-[50%]"
            : hasImage && hasText
            ? "max-w-[85%] overflow-hidden p-1.5 sm:max-w-[80%] sm:p-2 md:max-w-[70%]"
            : isShort
            ? "max-w-[75%] px-[18px] py-[11px] sm:max-w-[65%] sm:px-5 sm:py-3 md:max-w-[50%]"
            : isLong
            ? "max-w-[88%] px-[18px] py-[14px] sm:max-w-[82%] sm:px-5 sm:py-4 md:max-w-[75%]"
            : "max-w-[85%] px-[18px] py-[13px] sm:max-w-[80%] sm:px-5 sm:py-[15px] md:max-w-[70%]"
        } ${
          isUser
            ? "rounded-br-md bg-her-user-bubble/75 text-her-text shadow-[0_1px_6px_rgba(180,140,110,0.06)]"
            : "rounded-bl-md bg-her-ai-bubble/80 text-her-text shadow-[0_1px_6px_rgba(180,140,110,0.05),0_0_0_0.5px_rgba(221,208,194,0.15)]"
        }`}
      >
        {/* Reply quote preview — shown when this message replies to another */}
        {hasReplyTo && (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); scrollToQuoted(); }}
            aria-label={`View original message from ${message.replyTo!.role === "user" ? "you" : "satya"}`}
            className={`mb-1.5 flex w-full cursor-pointer items-start gap-2 rounded-[12px] px-3 py-2 text-left transition-colors duration-200 ${
              isUser
                ? "bg-her-text/[0.04] hover:bg-her-text/[0.07]"
                : "bg-her-surface/40 hover:bg-her-surface/60"
            }`}
          >
            <div className={`mt-0.5 h-full w-[2.5px] shrink-0 self-stretch rounded-full ${
              message.replyTo!.role === "user" ? "bg-her-accent/45" : "bg-her-text-muted/35"
            }`} />
            <div className="min-w-0 flex-1">
              <span className="block text-[10px] font-medium tracking-[0.06em] text-her-text-muted/60">
                {message.replyTo!.role === "user" ? "you" : "satya"}
              </span>
              <span className="block truncate text-[11px] leading-[1.45] text-her-text-muted/70 sm:text-[12px]">
                {truncateQuote(message.replyTo!.content)}
              </span>
            </div>
          </button>
        )}

        {/* Image loading placeholder — soft frame with presence */}
        {isImageLoading && !hasImage && (
          <div
            className="relative flex w-full items-center justify-center overflow-hidden rounded-[16px] bg-her-surface/60 sm:rounded-[18px]"
            style={{ aspectRatio: "4 / 3", maxHeight: "320px" }}
            role="status"
            aria-label="Generating image"
          >
            {/* Subtle shimmer overlay */}
            <div className="animate-image-shimmer absolute inset-0" />
            {/* Centered presence indicator */}
            <div className="relative z-10 flex flex-col items-center gap-3">
              <div className="animate-presence-breathe h-[7px] w-[7px] rounded-full bg-her-accent/45" />
              {hasText && (
                <span className="text-[11px] tracking-[0.04em] text-her-text-muted/30 italic">
                  {message.content}
                </span>
              )}
            </div>
          </div>
        )}

        {/* Image — user-attached or AI-generated */}
        {hasImage && (
          // eslint-disable-next-line @next/next/no-img-element -- mixed sources (base64 from generation, https from Storage); next/image loader config not worth the complexity here
          <img
            src={message.image}
            alt={isGeneratedImage ? "Generated image" : "Shared photo"}
            className={`w-full object-cover ${
              isGeneratedImage
                ? "animate-image-reveal rounded-[16px] shadow-[0_2px_20px_rgba(180,140,110,0.14)] sm:rounded-[18px]"
                : "rounded-[14px] sm:rounded-[16px]"
            } ${hasText ? "mb-2.5" : ""}`}
            style={{ maxHeight: isGeneratedImage ? "400px" : "300px" }}
          />
        )}

        {/* Streaming presence — shown during thinking/placeholder states */}
        {isThinkingState && (
          <div className="flex items-center gap-3 px-0.5 py-1">
            <div className="animate-presence-breathe h-[6px] w-[6px] rounded-full bg-her-accent/45" />
            <span className="text-[12px] tracking-[0.03em] text-her-text-muted/32 italic">
              {hasText ? message.content : (thinkingLabel || "thinking…")}
            </span>
          </div>
        )}

        {/* Text — or inline edit textarea when editing */}
        {isEditing ? (
          <div className="flex flex-col gap-2.5">
            <textarea
              ref={editTextareaRef}
              value={editContent}
              onChange={(e) => setEditContent(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") { e.preventDefault(); handleEditCancel(); }
                if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); handleEditSave(); }
              }}
              rows={Math.max(2, editContent.split("\n").length)}
              autoFocus
              className="w-full resize-none bg-transparent text-[13.5px] leading-[1.7] tracking-[0.005em] text-her-text outline-none sm:text-[14.5px] sm:leading-[1.75]"
            />
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={handleEditCancel}
                className="text-[11px] text-her-text-muted/40 transition-colors hover:text-her-text-muted/60"
              >
                cancel
              </button>
              <button
                type="button"
                onClick={handleEditSave}
                disabled={!editContent.trim() || editContent.trim() === message.content}
                className="text-[11px] text-her-accent/70 transition-colors hover:text-her-accent disabled:cursor-not-allowed disabled:opacity-30"
              >
                save
              </button>
            </div>
          </div>
        ) : message.isVoiceNote && message.audioUrl ? (
          <div className="px-1 py-1">
            <VoiceNotePlayer
              audioUrl={message.audioUrl}
              duration={message.audioDuration}
              transcript={message.content}
              isAssistant={!isUser}
              voiceEmotion={message.voiceEmotion}
            />
          </div>
        ) : hasText && !isThinkingState && !isImageLoading ? (
          <div className={`msg-text-selectable space-y-2 text-[13.5px] leading-[1.7] tracking-[0.005em] sm:text-[14.5px] sm:leading-[1.75] ${hasImage ? "px-3.5 pb-3 pt-1.5 sm:px-4" : ""}`}>
            {(() => {
              const blocks = parseMarkdownBlocks(message.content);
              return blocks.map((block, bIdx) => {
                const isLastBlock = bIdx === blocks.length - 1;
                if (block.type === "code-block") {
                  return (
                    <div
                      key={bIdx}
                      className="overflow-x-auto rounded-[12px] border border-her-border/35 bg-her-bg/75 px-3 py-2.5 font-mono text-[12px] leading-[1.55] text-her-text/90"
                    >
                      {block.language && (
                        <div className="mb-1 text-[9.5px] uppercase tracking-[0.1em] text-her-text-muted/55 select-none">
                          {block.language}
                        </div>
                      )}
                      <pre className="m-0 whitespace-pre">
                        <code>{block.code}</code>
                      </pre>
                      {isStreaming && isLastBlock && <span className="animate-stream-cursor" />}
                    </div>
                  );
                }
                if (block.type === "ul") {
                  return (
                    <ul key={bIdx} className="list-disc space-y-1 pl-5">
                      {block.items.map((itemTokens, itemIdx) => (
                        <li key={itemIdx}>
                          {renderInlineTokens(itemTokens)}
                          {isStreaming && isLastBlock && itemIdx === block.items.length - 1 && (
                            <span className="animate-stream-cursor" />
                          )}
                        </li>
                      ))}
                    </ul>
                  );
                }
                if (block.type === "ol") {
                  return (
                    <ol key={bIdx} className="list-decimal space-y-1 pl-5">
                      {block.items.map((itemTokens, itemIdx) => (
                        <li key={itemIdx}>
                          {renderInlineTokens(itemTokens)}
                          {isStreaming && isLastBlock && itemIdx === block.items.length - 1 && (
                            <span className="animate-stream-cursor" />
                          )}
                        </li>
                      ))}
                    </ol>
                  );
                }
                return (
                  <p key={bIdx} className="m-0">
                    {block.lines.map((lineTokens, lIdx) => (
                      <span key={lIdx}>
                        {lIdx > 0 && <br />}
                        {renderInlineTokens(lineTokens)}
                      </span>
                    ))}
                    {isStreaming && isLastBlock && <span className="animate-stream-cursor" />}
                  </p>
                );
              });
            })()}
          </div>
        ) : null}

        {/* Image actions — download, copy prompt, reuse, edit source */}
        {showActions && (
          <div className="flex flex-wrap gap-1 px-3 pb-2.5 pt-1">
            {/* Download */}
            {imageActions.onDownload && (
              <button
                onClick={() => imageActions.onDownload!(message.image!)}
                aria-label="Save image"
                className="min-h-[44px] min-w-[44px] rounded-full border border-her-border/12 bg-her-bg/50 px-2.5 py-1 text-[10px] text-her-text-muted/35 transition-all duration-150 hover:border-her-accent/15 hover:text-her-text-muted/55"
              >
                ↓ save
              </button>
            )}
            {/* Copy prompt */}
            {imageActions.onCopyPrompt && (
              <button
                onClick={() => {
                  imageActions.onCopyPrompt!();
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                }}
                aria-label={copied ? "Prompt copied" : "Copy image prompt"}
                className="min-h-[44px] min-w-[44px] rounded-full border border-her-border/12 bg-her-bg/50 px-2.5 py-1 text-[10px] text-her-text-muted/35 transition-all duration-150 hover:border-her-accent/15 hover:text-her-text-muted/55"
              >
                {copied ? "✓ copied" : "copy prompt"}
              </button>
            )}
            {/* Reuse prompt */}
            {imageActions.onReusePrompt && (
              <button
                onClick={() => imageActions.onReusePrompt!()}
                aria-label="Reuse this prompt in Image Studio"
                className="min-h-[44px] min-w-[44px] rounded-full border border-her-border/12 bg-her-bg/50 px-2.5 py-1 text-[10px] text-her-text-muted/35 transition-all duration-150 hover:border-her-accent/15 hover:text-her-text-muted/55"
              >
                reuse
              </button>
            )}
            {/* Use as edit source */}
            {imageActions.onUseAsEditSource && (
              <button
                onClick={() => imageActions.onUseAsEditSource!(message.image!)}
                aria-label="Edit this image"
                className="min-h-[44px] min-w-[44px] rounded-full border border-her-border/12 bg-her-bg/50 px-2.5 py-1 text-[10px] text-her-text-muted/35 transition-all duration-150 hover:border-her-accent/15 hover:text-her-text-muted/55"
              >
                edit this
              </button>
            )}
          </div>
        )}
      </div>

      {/* Reaction pills — displayed below the bubble */}
      {message.reactions && Object.keys(message.reactions).length > 0 && (
        <div className={`mt-1 flex flex-wrap gap-1 ${isUser ? "justify-end mr-1.5" : "justify-start ml-1.5"}`}>
          {Object.entries(message.reactions)
            .filter((entry): entry is [string, string[]] => Array.isArray(entry[1]) && entry[1].length > 0)
            .map(([emoji, reactors]) => (
            <button
              key={emoji}
              type="button"
              onClick={(e) => { e.stopPropagation(); handleEmojiPick(emoji); }}
              className={`flex items-center gap-0.5 rounded-full border px-1.5 py-0.5 text-[12px] transition-all duration-150 active:scale-[0.92] ${
                reactors.includes("user")
                  ? "border-her-accent/20 bg-her-accent/[0.07] shadow-[0_0_0_0.5px_rgba(201,110,90,0.1)]"
                  : "border-her-border/12 bg-her-bg/60"
              }`}
            >
              <span>{emoji}</span>
              {reactors.length > 1 && (
                <span className="text-[9px] text-her-text-muted/40">{reactors.length}</span>
              )}
            </button>
          ))}
        </div>
      )}

      {/* Emoji tray — mobile: floating above bubble on long-press, desktop: inline on hover */}
      {showEmojiTray && (
        <>
          {/* Invisible backdrop to close tray on tap-away (mobile) */}
          <div
            className="fixed inset-0 z-40 sm:hidden"
            onClick={() => setShowEmojiTray(false)}
            onTouchEnd={() => setShowEmojiTray(false)}
            aria-hidden="true"
          />
          <div
            role="group"
            aria-label="Emoji reactions"
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                setShowEmojiTray(false);
              }
            }}
            className={`animate-emoji-tray z-50 flex items-center gap-0.5 rounded-full border border-her-border/20 bg-white/95 px-1.5 py-1 shadow-[0_4px_20px_rgba(0,0,0,0.08),0_0_0_0.5px_rgba(0,0,0,0.04)] backdrop-blur-sm ${
              isUser
                ? "absolute -top-11 right-0 sm:static sm:mt-1 sm:self-end sm:mr-1"
                : "absolute -top-11 left-0 sm:static sm:mt-1 sm:self-start sm:ml-1"
            }`}
          >
            {REACTION_EMOJIS.map((emoji) => {
              const isActive = message.reactions?.[emoji]?.includes("user");
              return (
                <button
                  key={emoji}
                  type="button"
                  onClick={(e) => { e.stopPropagation(); handleEmojiPick(emoji); }}
                  className={`flex h-8 w-8 items-center justify-center rounded-full text-[17px] transition-all duration-150 active:scale-[0.85] sm:h-7 sm:w-7 sm:text-[15px] ${
                    isActive
                      ? "bg-her-accent/[0.10] scale-110"
                      : "hover:bg-her-surface/60"
                  }`}
                  aria-label={`React with ${emoji}`}
                >
                  {emoji}
                </button>
              );
            })}
            {/* "+" button — opens native emoji keyboard */}
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); openCustomEmoji(); }}
              className="flex h-8 w-8 items-center justify-center rounded-full text-her-text-muted/30 transition-all duration-150 hover:bg-her-surface/60 hover:text-her-text-muted/50 active:scale-[0.85] sm:h-7 sm:w-7"
              aria-label="Pick another emoji"
            >
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" className="h-4 w-4 sm:h-3.5 sm:w-3.5">
                <path d="M8.75 3.75a.75.75 0 0 0-1.5 0v3.5h-3.5a.75.75 0 0 0 0 1.5h3.5v3.5a.75.75 0 0 0 1.5 0v-3.5h3.5a.75.75 0 0 0 0-1.5h-3.5v-3.5Z" />
              </svg>
            </button>
            {/* Divider (mobile) */}
            <div className="mx-0.5 h-4 w-[1px] bg-her-border/15 sm:hidden" />
            {/* Copy (mobile) */}
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); handleCopyText(); setShowEmojiTray(false); }}
              className="flex h-8 min-w-[40px] items-center justify-center rounded-full px-2 text-[10px] tracking-[0.03em] text-her-text-muted/50 transition-all duration-150 active:scale-[0.85] hover:bg-her-surface/60 sm:hidden"
              aria-label={copied ? "Copied" : "Copy"}
            >
              {copied ? "✓" : "copy"}
            </button>
            {/* Listen / Speak — assistant messages only (mobile) */}
            {!isUser && onSpeak && hasText && !isDeleted && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setShowEmojiTray(false);
                  if (isSpeaking || isLoadingVoice) {
                    onStopSpeak?.();
                  } else {
                    onSpeak(message.content);
                  }
                }}
                className={`flex h-8 min-w-[40px] items-center justify-center rounded-full px-2 text-[10px] tracking-[0.03em] transition-all duration-150 active:scale-[0.85] hover:bg-her-surface/60 sm:hidden ${
                  isSpeaking || isLoadingVoice ? "bg-her-accent/15 text-her-accent font-medium" : "text-her-text-muted/50"
                }`}
                aria-label={isSpeaking ? "Stop voice" : isLoadingVoice ? "Cancel loading voice" : "Listen to this message"}
              >
                {isSpeaking ? "stop" : isLoadingVoice ? "loading…" : "listen"}
              </button>
            )}
            {/* Edit — user messages only (mobile) */}
            {canEdit && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setShowEmojiTray(false);
                  setIsEditing(true);
                  setEditContent(message.content);
                }}
                className="flex h-8 min-w-[40px] items-center justify-center rounded-full px-2 text-[10px] tracking-[0.03em] text-her-text-muted/50 transition-all duration-150 active:scale-[0.85] hover:bg-her-surface/60 sm:hidden"
                aria-label="Edit"
              >
                edit
              </button>
            )}
            {/* Delete — user messages only (mobile) */}
            {canDelete && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setShowEmojiTray(false);
                  onDelete!(message.id);
                }}
                className="flex h-8 min-w-[40px] items-center justify-center rounded-full px-2 text-[10px] tracking-[0.03em] text-her-text-muted/55 transition-all duration-150 active:scale-[0.85] hover:bg-red-50 hover:text-red-500 sm:hidden"
                aria-label="Delete"
              >
                del
              </button>
            )}
            {/* Hidden input to trigger native emoji keyboard */}
            <input
              ref={emojiInputRef}
              type="text"
              inputMode="text"
              autoComplete="off"
              className="absolute h-0 w-0 opacity-0"
              onChange={handleCustomEmojiInput}
              onBlur={() => { if (emojiInputRef.current) emojiInputRef.current.value = ""; }}
              tabIndex={-1}
            />
          </div>
        </>
      )}

      {/* Desktop action bar for user messages — appears on hover, replaces emoji-tray-on-hover */}
      {isUser && showActionBar && !isEditing && (
        <div className={`animate-fade-in mt-1 hidden items-center gap-0.5 sm:flex self-end mr-1`}>
          {/* React */}
          {canReact && (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); setShowActionBar(false); setShowEmojiTray(true); }}
              className="flex h-7 w-7 items-center justify-center rounded-full text-[14px] text-her-text-muted/30 transition-all duration-150 hover:bg-her-surface/60 hover:text-her-text-muted/55 active:scale-[0.85]"
              aria-label="React"
            >
              😊
            </button>
          )}
          {/* Copy */}
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); handleCopyText(); }}
            className="flex h-7 items-center justify-center rounded-full px-2 text-[10px] tracking-[0.03em] text-her-text-muted/35 transition-all duration-200 hover:bg-her-surface/60 hover:text-her-text-muted/55 active:scale-[0.94]"
            aria-label={copied ? "Copied" : "Copy text"}
          >
            {copied ? "✓ copied" : "copy"}
          </button>
          {/* Edit */}
          {canEdit && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setShowActionBar(false);
                setIsEditing(true);
                setEditContent(message.content);
              }}
              className="flex h-7 items-center justify-center rounded-full px-2 text-[10px] tracking-[0.03em] text-her-text-muted/35 transition-all duration-200 hover:bg-her-surface/60 hover:text-her-text-muted/55 active:scale-[0.94]"
              aria-label="Edit message"
            >
              edit
            </button>
          )}
          {/* Delete */}
          {canDelete && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setShowActionBar(false);
                onDelete!(message.id);
              }}
              className="flex h-7 items-center justify-center rounded-full px-2 text-[10px] tracking-[0.03em] text-her-text-muted/50 transition-all duration-200 hover:bg-red-50 hover:text-red-500 active:scale-[0.94]"
              aria-label="Delete message"
            >
              del
            </button>
          )}
        </div>
      )}

      {/* Desktop action row for HER messages — reply and listen buttons, visible on hover or while speaking */}
      {!isUser && !isStreaming && !isThinkingState && !isDeleted && (
        <div className="animate-fade-in mt-1 hidden items-center gap-1 sm:flex self-start ml-1">
          {onSpeak && hasText && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                if (isSpeaking || isLoadingVoice) {
                  onStopSpeak?.();
                } else {
                  onSpeak(message.content);
                }
              }}
              className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-[10px] tracking-[0.03em] transition-all duration-200 active:scale-[0.94] ${
                isSpeaking || isLoadingVoice
                  ? "bg-her-accent/15 text-her-accent font-medium"
                  : "text-her-text-muted/45 hover:bg-her-surface/60 hover:text-her-text-muted/70"
              }`}
              aria-label={isSpeaking ? "Stop voice" : isLoadingVoice ? "Loading voice, click to cancel" : "Listen to this message"}
              title={isSpeaking ? "Stop voice" : isLoadingVoice ? "Preparing voice… click to cancel" : "Listen to Satya"}
            >
              {isSpeaking ? (
                <>
                  <span className="h-1.5 w-1.5 rounded-full bg-her-accent animate-ping" />
                  <span>stop</span>
                </>
              ) : isLoadingVoice ? (
                <>
                  <span className="h-1.5 w-1.5 rounded-full bg-her-accent/70 animate-pulse" />
                  <span>loading…</span>
                </>
              ) : (
                <>
                  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-3 w-3">
                    <path d="M10 3.75a.75.75 0 00-1.264-.546L4.703 7H3.25A2.25 2.25 0 001 9.25v1.5A2.25 2.25 0 003.25 13h1.453l4.033 3.796A.75.75 0 0010 16.25V3.75zM14.28 6.22a.75.75 0 011.06 0 6.75 6.75 0 010 7.56.75.75 0 11-1.06-1.06 5.25 5.25 0 000-5.44.75.75 0 010-1.06z" />
                  </svg>
                  <span>listen</span>
                </>
              )}
            </button>
          )}

          {canReply && showReplyBtn && (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onReply!(message); setShowReplyBtn(false); setShowEmojiTray(false); }}
              className="flex items-center gap-1 rounded-full px-2.5 py-1 text-[10px] tracking-[0.03em] text-her-text-muted/35 transition-all duration-200 hover:bg-her-surface/60 hover:text-her-text-muted/55 active:scale-[0.94]"
              aria-label="Reply to this message"
            >
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" className="h-3 w-3 -scale-x-100">
                <path d="M1.75 1.002a.75.75 0 1 0 0 1.5h6.5a3.75 3.75 0 0 1 0 7.5h-3.44l1.72-1.72a.75.75 0 0 0-1.06-1.06l-3 3a.75.75 0 0 0 0 1.06l3 3a.75.75 0 1 0 1.06-1.06l-1.72-1.72h3.44a5.25 5.25 0 0 0 0-10.5h-6.5Z" />
              </svg>
              <span>reply</span>
            </button>
          )}
        </div>
      )}

      {/* Edited indicator + Timestamp */}
      {(message.edited_at || (showTimestamp && message.timestamp > 0)) && (
        <div className={`mt-1.5 flex items-center gap-1.5 ${isUser ? "mr-1.5 justify-end" : "ml-1.5 justify-start"}`}>
          {message.edited_at && !isEditing && (
            <span className="text-[9.5px] tracking-[0.04em] text-her-text-muted/45">
              edited
            </span>
          )}
          {showTimestamp && message.timestamp > 0 && (
            <span className="text-[10px] tracking-wide text-her-text-muted/50">
              {time}
            </span>
          )}
        </div>
      )}
      </div>{/* end swipeable wrapper */}
    </div>
  );
}

const MessageBubble = memo(MessageBubbleInner);
export default MessageBubble;
