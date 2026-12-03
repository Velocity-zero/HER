import type { Message } from "./types";

/**
 * Pure, synchronous conversation turn-state helpers shared by ChatClient
 * and unit tests.
 *
 * Why this exists:
 * - React state updates (`setMessages`) are asynchronous under React 19
 *   batching AND throttled (~120ms) during full-screen Phone Call Mode.
 * - Reading a `messagesRef` that only syncs during React render causes Turn N+1
 *   (or background memory extraction / barge-in interrupts) to miss Turn N's
 *   assistant reply or read an empty placeholder.
 * - Keeping a single synchronous state reducer applied to BOTH the mutable ref
 *   and React state guarantees multi-turn history is never dropped or stale.
 */

export function appendUserMessageToHistory(
  current: Message[],
  userMessage: Message,
  isRetry: boolean
): Message[] {
  if (isRetry) return current;
  return [...current, userMessage];
}

export function appendAssistantPlaceholder(
  current: Message[],
  assistantId: string,
  timestamp: number,
  extra?: Partial<Message>
): Message[] {
  if (current.some((m) => m.id === assistantId)) {
    return current;
  }
  return [
    ...current,
    {
      id: assistantId,
      role: "assistant",
      content: "",
      timestamp,
      ...extra,
    },
  ];
}

export function updateAssistantMessageContent(
  current: Message[],
  assistantId: string,
  content: string,
  timestamp?: number
): Message[] {
  let found = false;
  const next = current.map((m) => {
    if (m.id !== assistantId) return m;
    found = true;
    return timestamp !== undefined
      ? { ...m, content, timestamp }
      : { ...m, content };
  });
  if (!found) {
    return [
      ...current,
      {
        id: assistantId,
        role: "assistant",
        content,
        timestamp: timestamp ?? Date.now(),
      },
    ];
  }
  return next;
}

/**
 * Finalizes an aborted assistant stream (e.g. voice barge-in or Stop Generating):
 * - If Satya already generated/spoke partial text, commit it cleanly so the next
 *   turn has continuity of what was already spoken.
 * - If no text was generated yet, remove the empty placeholder so an empty
 *   assistant message never pollutes multi-turn history.
 */
export function finalizeAbortedAssistantMessage(
  current: Message[],
  assistantId: string,
  partialText: string,
  timestamp = Date.now()
): { messages: Message[]; committedText: string | null } {
  const trimmed = partialText.trim();
  if (trimmed.length > 0) {
    return {
      messages: updateAssistantMessageContent(current, assistantId, partialText, timestamp),
      committedText: partialText,
    };
  }
  return {
    messages: current.filter((m) => m.id !== assistantId),
    committedText: null,
  };
}

/**
 * Builds the sanitized message array sent to POST /api/chat.
 * Excludes soft-deleted messages and empty in-flight assistant placeholders
 * so malformed turns never confuse the LLM.
 */
export function buildApiChatMessages(messages: Message[]): Message[] {
  return messages
    .filter((m) => !m.is_deleted && !(m.role === "assistant" && m.id !== "greeting" && m.content.trim() === ""))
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
}

/**
 * Deduplicates incoming DB messages (which carry Postgres UUID `id` plus optional
 * `client_message_id`) against optimistic client messages (which carry `client_message_id`
 * as their `id`) so background refresh never appends duplicate turns.
 */
export function mergeIncomingDbMessages(
  current: Message[],
  incoming: Array<Message & { clientMessageId?: string | null }>
): Message[] {
  if (incoming.length === 0) return current;

  const existingIds = new Set<string>();
  for (const m of current) {
    existingIds.add(m.id);
  }

  const fresh: Message[] = [];
  for (const item of incoming) {
    if (existingIds.has(item.id)) continue;
    if (item.clientMessageId && existingIds.has(item.clientMessageId)) continue;

    // Fallback dedupe for legacy DB rows without client_message_id: same role + exact content within 60s
    const looksLikeLocalCopy = current.some(
      (m) =>
        m.role === item.role &&
        m.content.trim() === item.content.trim() &&
        Math.abs(m.timestamp - item.timestamp) < 60_000
    );
    if (looksLikeLocalCopy) continue;

    // Strip internal helper field before storing in UI state
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { clientMessageId: _clientMessageId, ...uiMsg } = item;
    fresh.push(uiMsg);
    existingIds.add(uiMsg.id);
  }

  return fresh.length > 0 ? [...current, ...fresh] : current;
}

/**
 * Coordinates single-flight conversation creation so rapid Turn 1 -> Turn 2
 * sends never race to create two separate conversations in Supabase.
 */
export class ConversationIdCoordinator {
  private activeId: string | null = null;
  private inFlightPromise: Promise<string | null> | null = null;

  public getCurrent(): string | null {
    return this.activeId;
  }

  public setCurrent(id: string | null): void {
    this.activeId = id;
    if (id !== null) {
      this.inFlightPromise = null;
    }
  }

  public reset(): void {
    this.activeId = null;
    this.inFlightPromise = null;
  }

  public async resolveOrCreate(
    createFn: () => Promise<string | null>
  ): Promise<string | null> {
    if (this.activeId) return this.activeId;
    if (this.inFlightPromise) return this.inFlightPromise;

    const promise = createFn()
      .then((newId) => {
        if (newId && this.inFlightPromise === promise) {
          this.activeId = newId;
        }
        return newId;
      })
      .catch(() => null)
      .finally(() => {
        if (this.inFlightPromise === promise) {
          this.inFlightPromise = null;
        }
      });

    this.inFlightPromise = promise;
    return promise;
  }
}
