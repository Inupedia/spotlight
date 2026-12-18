import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { TokenUsage } from "@deepseek-ai/dsh-llm";
import type { ApprovalOutcome, ApprovalRequest } from "@deepseek-ai/dsh-user-approval";
import type {
  AskUserQuestionAnswer,
  AskUserQuestionItem,
  AskUserQuestionOption,
  AskUserQuestionRequest,
} from "@deepseek-ai/dsh-user-questions";
import {
  createSpokenPhraseSink,
  type SpotlightUserQuestionAnswerEntry,
  type SpotlightUserQuestionPrompt,
} from "@inupedia/spotlight-protocol";
import type { SpotlightSkillScopeController } from "./skillProviderPlugin.js";

export interface ActiveTurnInteractionSink {
  interactionMode?: "text" | "voice";
  onReasoningDelta(delta: string): void;
  onAssistantDelta(delta: string): void;
  onVoiceSentence(sentence: { index: number; text: string }): void;
  onUsage(usage: TokenUsage): void;
  onSkillUsed(skill: {
    name: string;
    displayName: string;
    source: "model" | "user";
  }): void;
  onUserQuestionRequested(request: {
    requestId: string;
    questions: SpotlightUserQuestionPrompt[];
    signal?: AbortSignal;
  }): Promise<SpotlightUserQuestionAnswerEntry[]>;
  onApprovalRequested?(request: {
    toolName: string;
    callId?: string;
    reason?: string;
    signal?: AbortSignal;
  }): Promise<ApprovalOutcome>;
}

/**
 * Bridges DSH's live streaming frames (`agent/assistant-stream`), explicit skill
 * invocations (`skill` tool calls), `ctx.userQuestions` (`ask_user_question`),
 * and `ctx.approval` (`approval/request`) onto Spotlight's real-time SSE events.
 */
export class SpotlightInteractionController {
  private readonly disposers: Array<() => void> = [];
  private activeSink: ActiveTurnInteractionSink | null = null;
  private phraseSink: ReturnType<typeof createSpokenPhraseSink> | null = null;

  constructor(
    rootCtx: Context,
    agentCtx: Context,
    private readonly boundAgent: Agent,
    private readonly skillScope: SpotlightSkillScopeController,
  ) {
    this.disposers.push(
      rootCtx.on("agent/assistant-stream", ({ agent, frame }) => {
        if (agent !== this.boundAgent || !this.activeSink) return;
        if (frame.type === "end") {
          this.flushVoiceSink();
          return;
        }
        if (frame.type !== "chunk") return;
        const chunk = frame.chunk;
        if (chunk.type === "reasoning-delta" && chunk.text) {
          this.activeSink.onReasoningDelta(chunk.text);
          return;
        }
        if (chunk.type === "text-delta" && chunk.text) {
          this.activeSink.onAssistantDelta(chunk.text);
          this.phraseSink?.push(chunk.text);
          return;
        }
        if (chunk.type === "tool-call-delta") {
          this.phraseSink?.reset();
          return;
        }
        if (chunk.type === "block-end" && chunk.block.type === "tool-call") {
          if (chunk.block.name === "skill") {
            try {
              const parsed = JSON.parse(chunk.block.arguments || "{}") as {
                name?: unknown;
              };
              if (typeof parsed.name === "string") {
                const resolved = this.skillScope.resolveByDshOrOriginalName(
                  parsed.name,
                );
                this.activeSink.onSkillUsed({
                  name: resolved?.originalName ?? parsed.name,
                  displayName: resolved?.displayName ?? parsed.name,
                  source: "model",
                });
              }
            } catch {
              // Ignore malformed tool-call JSON preview; DSH executor reports validation errors.
            }
          }
          return;
        }
        if (chunk.type === "usage") {
          this.activeSink.onUsage(chunk.usage);
        }
      }),
    );

    this.disposers.push(
      agentCtx.on(
        "user-questions/request",
        async (
          request: AskUserQuestionRequest,
          next: () => Promise<AskUserQuestionAnswer>,
        ): Promise<AskUserQuestionAnswer> => {
          if (request.agent && request.agent !== this.boundAgent) {
            return next();
          }
          const sink = this.activeSink;
          if (!sink) return next();

          const requestId = crypto.randomUUID();
          const prompts: SpotlightUserQuestionPrompt[] = request.questions.map(
            (q: AskUserQuestionItem) => ({
              id: q.id,
              ...(q.header ? { header: q.header } : {}),
              question: q.question,
              ...(q.detail ? { detail: q.detail } : {}),
              ...(q.multiSelect !== undefined
                ? { multiSelect: q.multiSelect }
                : {}),
              ...(Array.isArray(q.options)
                ? {
                    options: q.options.map((opt: AskUserQuestionOption) => ({
                      label: opt.label,
                      ...(opt.description
                        ? { description: opt.description }
                        : {}),
                    })),
                  }
                : {}),
            }),
          );

          const entries = await sink.onUserQuestionRequested({
            requestId,
            questions: prompts,
            signal: request.signal,
          });

          return {
            answers: request.questions.map((q: AskUserQuestionItem) => {
              const matched = entries.find((entry) => entry.id === q.id);
              const selected = matched?.selected?.filter(Boolean) ?? [];
              const customText = matched?.customText?.trim();
              if (customText) {
                return {
                  id: q.id,
                  selected,
                  custom: customText,
                };
              }
              return {
                id: q.id,
                selected:
                  selected.length > 0
                    ? selected
                    : q.options?.[0]?.label
                      ? [q.options[0].label]
                      : [],
              };
            }),
          };
        },
      ),
    );

    this.disposers.push(
      agentCtx.on(
        "approval/request",
        async (
          request: ApprovalRequest,
          next: () => Promise<ApprovalOutcome>,
        ): Promise<ApprovalOutcome> => {
          if (request.agent !== this.boundAgent || !this.activeSink?.onApprovalRequested) {
            return next();
          }
          return this.activeSink.onApprovalRequested({
            toolName: request.toolName,
            callId: request.callId ? String(request.callId) : undefined,
            reason: request.reason,
            signal: request.signal,
          });
        },
      ),
    );
  }

  attachTurnSink(sink: ActiveTurnInteractionSink): () => void {
    this.activeSink = sink;
    this.phraseSink =
      sink.interactionMode === "voice"
        ? createSpokenPhraseSink({
            onPhrase: (phrase) => {
              sink.onVoiceSentence({
                index: phrase.index,
                text: phrase.text,
              });
            },
          })
        : null;
    return () => {
      this.flushVoiceSink();
      if (this.activeSink === sink) {
        this.activeSink = null;
        this.phraseSink = null;
      }
    };
  }

  private flushVoiceSink(): void {
    this.phraseSink?.finish();
  }

  dispose(): void {
    this.flushVoiceSink();
    this.activeSink = null;
    this.phraseSink = null;
    for (const dispose of this.disposers) dispose();
    this.disposers.length = 0;
  }
}
