/**
 * Satya (HER) — Groq Ultra-Fast LLM Provider
 *
 * Uses Groq OpenAI-compatible inference (e.g. `qwen/qwen3.8-27b`, ~500ms latency)
 * with `reasoning_effort: "none"` for crisp, emotionally natural companion chat.
 */

import { ModelMessage } from "../types";
import { ChatProvider, ProviderCapabilities, ProviderOptions } from "./types";

export const DEFAULT_GROQ_CHAT_MODEL = "qwen/qwen3.8-27b";
export const GROQ_CHAT_BASE_URL = "https://api.groq.com/openai/v1";

export class GroqProvider implements ChatProvider {
  public providerName = "groq";
  public capabilities: ProviderCapabilities = {
    supportsStreaming: true,
    supportsVision: false,
    supportsJsonMode: true,
    supportsReasoning: false,
    supportsFunctionCalling: true,
    supportsToolUse: true,
  };

  public get modelName(): string {
    return process.env.GROQ_CHAT_MODEL?.trim() || DEFAULT_GROQ_CHAT_MODEL;
  }

  private getApiKey(): string {
    const key = process.env.GROQ_API_KEY?.trim();
    if (!key || key.startsWith("your_")) {
      throw new Error("Missing GROQ_API_KEY.");
    }
    return key;
  }

  public async generate(
    messages: ModelMessage[],
    options: ProviderOptions = {}
  ): Promise<string> {
    const apiKey = this.getApiKey();
    const model = this.modelName;
    const body: Record<string, unknown> = {
      model,
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
      max_tokens: options.max_tokens ?? 1024,
      temperature: options.temperature ?? 0.72,
      top_p: options.top_p ?? 0.9,
      stream: false,
    };
    if (model.includes("qwen3")) {
      body.reasoning_effort = "none";
    }

    const res = await fetch(`${GROQ_CHAT_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      if (res.status === 429) throw new Error("429 Too Many Requests");
      if (res.status === 401 || res.status === 403) throw new Error(`Auth failure (${res.status})`);
      throw new Error(`Groq API error (${res.status}): ${errBody.slice(0, 150)}`);
    }

    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content;
    if (!text) throw new Error("Groq returned an empty response");
    return text.trim();
  }

  public async *stream(
    messages: ModelMessage[],
    options: ProviderOptions = {}
  ): AsyncGenerator<string> {
    const apiKey = this.getApiKey();
    const model = this.modelName;
    const body: Record<string, unknown> = {
      model,
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
      max_tokens: options.max_tokens ?? 1024,
      temperature: options.temperature ?? 0.72,
      top_p: options.top_p ?? 0.9,
      stream: true,
    };
    if (model.includes("qwen3")) {
      body.reasoning_effort = "none";
    }

    const res = await fetch(`${GROQ_CHAT_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      if (res.status === 429) throw new Error("429 Too Many Requests");
      if (res.status === 401 || res.status === 403) throw new Error(`Auth failure (${res.status})`);
      throw new Error(`Groq Stream API error (${res.status}): ${errBody.slice(0, 150)}`);
    }

    if (!res.body) throw new Error("Groq returned no response body");

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let chunksEmitted = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith("data: ")) continue;
        const dataStr = trimmed.slice(6).trim();
        if (dataStr === "[DONE]") continue;
        try {
          const parsed = JSON.parse(dataStr);
          const delta = parsed?.choices?.[0]?.delta?.content;
          if (delta) {
            chunksEmitted++;
            yield delta;
          }
        } catch {}
      }
    }

    if (chunksEmitted === 0) {
      throw new Error("Groq stream completed with zero chunks");
    }
  }
}
