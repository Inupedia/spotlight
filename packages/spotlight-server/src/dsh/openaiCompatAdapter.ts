import { brandString } from "@deepseek-ai/dsh-brand";
import {
  attributionHeaders,
  LlmAdapter,
  LlmError,
  type ContentBlock,
  type FinishReason,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type RequestMessage,
  type StreamChunk,
  type TokenUsage,
  type ToolCallId,
} from "@deepseek-ai/dsh-llm";
import { extractTextContent } from "@deepseek-ai/dsh-llm/message";

export interface SpotlightModelConfig {
  apiKey: string;
  baseURL?: string;
  model: string;
  routerModel?: string;
  timeoutMs?: number;
  contextWindow?: number;
  maxTokens?: number;
  fetchImpl?: typeof fetch;
}

export interface SpotlightModelCatalogEntry {
  id: string;
  ownedBy?: string;
}

const NON_CHAT_MODEL_ID =
  /(?:embedding|reranker|image|kolors|wan[-/]|cosyvoice|sensevoice|asr|tts|ocr|diffusion|diariz)/iu;

export function normalizeOpenAiBaseUrl(raw?: string): string {
  const trimmed = (raw?.trim() || "https://api.openai.com/v1").replace(
    /\/+$/u,
    "",
  );
  try {
    const parsed = new URL(trimmed);
    if (!parsed.pathname || parsed.pathname === "/") {
      parsed.pathname = "/v1";
      return parsed.toString().replace(/\/+$/u, "");
    }
  } catch {
    // Preserve custom relative or proxy URLs as-is.
  }
  return trimmed;
}

export async function fetchAvailableModels(
  config: SpotlightModelConfig,
): Promise<SpotlightModelCatalogEntry[]> {
  const baseURL = normalizeOpenAiBaseUrl(config.baseURL);
  const fetchFn = config.fetchImpl ?? fetch;
  const response = await fetchFn(`${baseURL}/models`, {
    headers: {
      ...attributionHeaders(),
      Authorization: `Bearer ${config.apiKey}`,
    },
    signal: AbortSignal.timeout(config.timeoutMs ?? 10_000),
  });
  if (!response.ok) {
    throw new Error(`Model provider returned HTTP ${response.status}`);
  }
  const payload = (await response.json()) as {
    data?: Array<{ id?: unknown; owned_by?: unknown }>;
  };
  if (!Array.isArray(payload.data)) {
    throw new Error("Model provider returned an invalid catalog");
  }
  return payload.data
    .filter(
      (item): item is { id: string; owned_by?: unknown } =>
        typeof item?.id === "string" &&
        Boolean(item.id.trim()) &&
        !NON_CHAT_MODEL_ID.test(item.id),
    )
    .map((item) => ({
      id: item.id,
      ...(typeof item.owned_by === "string" ? { ownedBy: item.owned_by } : {}),
    }));
}

interface WireToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

interface WireMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  reasoning_content?: string;
  tool_calls?: WireToolCall[];
  tool_call_id?: string;
}

function renderDeveloperOrMidSystemBlocks(blocks: readonly ContentBlock[]): string {
  const parts: string[] = [];
  const text = extractTextContent(blocks, { separator: "\n", trim: true });
  if (text) parts.push(text);
  const added = blocks
    .filter((b): b is Extract<ContentBlock, { type: "tool-addition" }> => b.type === "tool-addition")
    .map((b) => b.toolName);
  const removed = blocks
    .filter((b): b is Extract<ContentBlock, { type: "tool-removal" }> => b.type === "tool-removal")
    .map((b) => b.toolName);
  if (added.length > 0) {
    parts.push(`Newly available tools in this view: ${added.join(", ")}.`);
  }
  if (removed.length > 0) {
    parts.push(`Unmounted tools no longer available: ${removed.join(", ")}.`);
  }
  return parts.join("\n").trim();
}

function serializeMessages(
  options: GenerateOptions,
  includeReasoningContent: boolean,
): WireMessage[] {
  const out: WireMessage[] = [];
  let seenNonSystem = false;

  if (options.system?.trim()) {
    out.push({ role: "system", content: options.system.trim() });
  }

  for (const msg of options.messages as RequestMessage[]) {
    if (msg.role === "system") {
      const text = renderDeveloperOrMidSystemBlocks(msg.content);
      if (!text) continue;
      if (!seenNonSystem) {
        if (out.length === 1 && out[0]?.role === "system" && out[0].content) {
          out[0].content = `${out[0].content}\n\n${text}`;
        } else {
          out.push({ role: "system", content: text });
        }
      } else {
        out.push({
          role: "user",
          content: `<system-reminder>\n${text}\n</system-reminder>`,
        });
      }
      continue;
    }

    seenNonSystem = true;

    if (msg.role === "developer") {
      const text = renderDeveloperOrMidSystemBlocks(msg.content);
      if (!text) continue;
      out.push({
        role: "user",
        content: `<system-reminder>\n${text}\n</system-reminder>`,
      });
      continue;
    }

    if (msg.role === "user") {
      const text = extractTextContent(msg.content, { separator: "\n" });
      out.push({ role: "user", content: text });
      continue;
    }

    if (msg.role === "assistant") {
      const text = extractTextContent(msg.content, { separator: "" });
      const reasoning = msg.content
        .filter(
          (block): block is Extract<ContentBlock, { type: "reasoning" }> =>
            block.type === "reasoning",
        )
        .map((block) => block.text)
        .join("");
      const toolCalls = msg.content
        .filter(
          (block): block is Extract<ContentBlock, { type: "tool-call" }> =>
            block.type === "tool-call",
        )
        .map((block) => ({
          id: block.id,
          type: "function" as const,
          function: {
            name: block.name,
            arguments: block.arguments || "{}",
          },
        }));

      const wire: WireMessage = {
        role: "assistant",
        content: text || (toolCalls.length > 0 ? "" : ""),
      };
      if (includeReasoningContent && reasoning) {
        wire.reasoning_content = reasoning;
      }
      if (toolCalls.length > 0) {
        wire.tool_calls = toolCalls;
      }
      out.push(wire);
      continue;
    }

    if (msg.role === "tool") {
      const text = extractTextContent(msg.content, { separator: "\n" });
      out.push({
        role: "tool",
        tool_call_id: msg.toolCallId,
        content:
          text ||
          (msg.isError
            ? JSON.stringify({ error: "Tool execution failed" })
            : JSON.stringify({ ok: true })),
      });
    }
  }

  return out;
}

function classifyHttpError(
  status: number,
): "AUTH" | "RATE_LIMIT" | "INVALID_REQUEST" | "SERVER" {
  if (status === 401 || status === 403) return "AUTH";
  if (status === 429) return "RATE_LIMIT";
  if (status === 400 || status === 422) return "INVALID_REQUEST";
  return "SERVER";
}

interface ActiveToolStreamState {
  blockIndex: number;
  id: ToolCallId;
  name: string;
  arguments: string;
}

export class SpotlightOpenAiCompatAdapter extends LlmAdapter {
  constructor(private readonly config: SpotlightModelConfig) {
    super();
  }

  override async resolveModel(
    provider: string,
    model: string,
  ): Promise<LlmResolvedModelInfo> {
    return {
      provider,
      id: model,
      name: model,
      context: { contextWindow: this.config.contextWindow ?? 128_000 },
      defaultMaxTokens: this.config.maxTokens ?? 4096,
      inputModalities: ["text"],
    };
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const baseURL = normalizeOpenAiBaseUrl(this.config.baseURL);
    const fetchFn = this.config.fetchImpl ?? fetch;
    const isDeepSeek =
      /^deepseek/iu.test(options.model) || baseURL.includes("deepseek.com");

    const messages = serializeMessages(options, isDeepSeek);
    const tools =
      options.tools && options.tools.length > 0
        ? options.tools.map((tool) => ({
            type: "function" as const,
            function: {
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters ?? {
                type: "object",
                properties: {},
              },
            },
          }))
        : undefined;

    const body: Record<string, unknown> = {
      model: options.model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      temperature: options.temperature ?? 0.1,
    };
    if (options.maxTokens) body.max_tokens = options.maxTokens;
    if (options.stop && options.stop.length > 0) body.stop = options.stop;
    if (tools) body.tools = tools;

    const signals: AbortSignal[] = [];
    if (options.signal) signals.push(options.signal);
    if (this.config.timeoutMs && this.config.timeoutMs > 0) {
      signals.push(AbortSignal.timeout(this.config.timeoutMs));
    }
    const signal =
      signals.length === 0
        ? undefined
        : signals.length === 1
          ? signals[0]
          : AbortSignal.any(signals);

    const response = await fetchFn(`${baseURL}/chat/completions`, {
      method: "POST",
      headers: {
        ...attributionHeaders(),
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.config.apiKey}`,
      },
      body: JSON.stringify(body),
      signal,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      const isContextOverflow =
        /context_length|maximum context|too many tokens/iu.test(errText);
      const code = isContextOverflow
        ? "CONTEXT_WINDOW_EXCEEDED"
        : classifyHttpError(response.status);
      throw new LlmError(
        `LLM HTTP ${response.status}: ${errText.slice(0, 400) || response.statusText}`,
        code,
        { status: response.status },
      );
    }

    if (!response.body) {
      throw new LlmError("LLM response body is empty", "EMPTY_RESPONSE");
    }

    let nextBlockIndex = 0;
    let reasoningBlockIndex: number | null = null;
    let reasoningText = "";
    let textBlockIndex: number | null = null;
    let textAcc = "";
    const toolStates = new Map<number, ActiveToolStreamState>();
    let finishReasonKind: "stop" | "tool-calls" | "max-tokens" = "stop";
    let latestUsage: TokenUsage | null = null;

    const closeReasoning = function* (): Generator<StreamChunk> {
      if (reasoningBlockIndex !== null) {
        yield {
          type: "block-end",
          index: reasoningBlockIndex,
          block: { type: "reasoning", text: reasoningText },
        };
        reasoningBlockIndex = null;
      }
    };

    const closeText = function* (): Generator<StreamChunk> {
      if (textBlockIndex !== null) {
        yield {
          type: "block-end",
          index: textBlockIndex,
          block: { type: "text", text: textAcc },
        };
        textBlockIndex = null;
      }
    };

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const processLine = function* (rawLine: string): Generator<StreamChunk> {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") return;

      let parsed: {
        choices?: Array<{
          delta?: {
            content?: string | null;
            reasoning_content?: string | null;
            tool_calls?: Array<{
              index?: number;
              id?: string;
              function?: { name?: string; arguments?: string };
            }>;
          };
          finish_reason?: string | null;
        }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
          prompt_cache_hit_tokens?: number;
          prompt_tokens_details?: { cached_tokens?: number };
          completion_tokens_details?: { reasoning_tokens?: number };
        } | null;
      };
      try {
        parsed = JSON.parse(payload);
      } catch {
        return;
      }

      if (parsed.usage && typeof parsed.usage.prompt_tokens === "number") {
        const totalPrompt = parsed.usage.prompt_tokens;
        const cached =
          parsed.usage.prompt_cache_hit_tokens ??
          parsed.usage.prompt_tokens_details?.cached_tokens ??
          0;
        const uncachedInput = Math.max(0, totalPrompt - cached);
        const outputTokens = parsed.usage.completion_tokens ?? 0;
        latestUsage = {
          inputTokens: uncachedInput,
          outputTokens,
          totalTokens:
            parsed.usage.total_tokens ?? totalPrompt + outputTokens,
          ...(cached > 0 ? { cacheReadTokens: cached } : {}),
          ...(typeof parsed.usage.completion_tokens_details?.reasoning_tokens ===
          "number"
            ? {
                reasoningTokens:
                  parsed.usage.completion_tokens_details.reasoning_tokens,
              }
            : {}),
        };
      }

      const choice = parsed.choices?.[0];
      if (!choice) return;

      const delta = choice.delta;
      if (delta?.reasoning_content) {
        if (reasoningBlockIndex === null) {
          reasoningBlockIndex = nextBlockIndex++;
          yield {
            type: "block-start",
            index: reasoningBlockIndex,
            blockType: "reasoning",
          };
        }
        reasoningText += delta.reasoning_content;
        yield {
          type: "reasoning-delta",
          index: reasoningBlockIndex,
          text: delta.reasoning_content,
        };
      }

      if (delta?.content) {
        yield* closeReasoning();
        if (textBlockIndex === null) {
          textBlockIndex = nextBlockIndex++;
          yield {
            type: "block-start",
            index: textBlockIndex,
            blockType: "text",
          };
        }
        textAcc += delta.content;
        yield {
          type: "text-delta",
          index: textBlockIndex,
          text: delta.content,
        };
      }

      if (Array.isArray(delta?.tool_calls)) {
        yield* closeReasoning();
        yield* closeText();
        for (const tc of delta.tool_calls) {
          const slot = tc.index ?? 0;
          let state = toolStates.get(slot);
          if (!state) {
            const callId = brandString<ToolCallId>(
              tc.id?.trim() || `call_${crypto.randomUUID()}`,
            );
            const blockIndex = nextBlockIndex++;
            state = {
              blockIndex,
              id: callId,
              name: tc.function?.name ?? "",
              arguments: "",
            };
            toolStates.set(slot, state);
            yield {
              type: "block-start",
              index: blockIndex,
              blockType: "tool-call",
            };
          } else if (tc.function?.name && !state.name) {
            state.name = tc.function.name;
          }
          const argsDelta = tc.function?.arguments ?? "";
          state.arguments += argsDelta;
          if (tc.function?.name || argsDelta) {
            yield {
              type: "tool-call-delta",
              index: state.blockIndex,
              id: state.id,
              ...(tc.function?.name ? { name: tc.function.name } : {}),
              argumentsDelta: argsDelta,
            };
          }
        }
      }

      if (choice.finish_reason) {
        if (choice.finish_reason === "tool_calls") {
          finishReasonKind = "tool-calls";
        } else if (choice.finish_reason === "length") {
          finishReasonKind = "max-tokens";
        } else {
          finishReasonKind = "stop";
        }
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newlineIdx = buffer.indexOf("\n");
        while (newlineIdx >= 0) {
          const line = buffer.slice(0, newlineIdx);
          buffer = buffer.slice(newlineIdx + 1);
          yield* processLine(line);
          newlineIdx = buffer.indexOf("\n");
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        for (const line of buffer.split("\n")) {
          yield* processLine(line);
        }
      }
    } finally {
      reader.releaseLock();
    }

    yield* closeReasoning();
    yield* closeText();
    for (const state of [...toolStates.values()].sort(
      (a, b) => a.blockIndex - b.blockIndex,
    )) {
      yield {
        type: "block-end",
        index: state.blockIndex,
        block: {
          type: "tool-call",
          id: state.id,
          name: state.name,
          arguments: state.arguments || "{}",
        },
      };
    }
    if (toolStates.size > 0) {
      finishReasonKind = "tool-calls";
    }
    if (latestUsage) {
      yield { type: "usage", usage: latestUsage };
    }
    const reason: FinishReason = { kind: finishReasonKind };
    yield { type: "finish", reason };
  }
}
