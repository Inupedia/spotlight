import type {
  HostToolProgressRequest,
  HostToolResultRequest,
  HostToolResultResponse,
  SpotlightItem,
  SpotlightToolApprovalRequest,
  SpotlightToolApprovalResponse,
  SpotlightTurnEvent,
  SpotlightUserQuestionAnswerEntry,
  SpotlightUserQuestionAnswerRequest,
  SpotlightUserQuestionItem,
} from "@inupedia/spotlight-protocol";

export type SpotlightToolCallItem = Extract<SpotlightItem, { type: "tool_call" }>;
export type SpotlightTurnCompletedSummary = Extract<
  SpotlightTurnEvent,
  { type: "turn.completed" }
>["summary"];

export interface SpotlightTurnDriverToolResult {
  success: boolean;
  output?: unknown;
  error?: string;
  errorCode?: HostToolResultRequest["errorCode"];
  trace?: HostToolResultRequest["trace"];
  uiContext?: HostToolResultRequest["uiContext"];
  activeTools?: HostToolResultRequest["activeTools"];
  scopeId?: HostToolResultRequest["scopeId"];
  activeToolDelta?: HostToolResultRequest["activeToolDelta"];
  activeToolNames?: HostToolResultRequest["activeToolNames"];
  activeToolRevision?: HostToolResultRequest["activeToolRevision"];
}

export interface SpotlightApprovalDecision {
  approved: boolean;
  reason?: string;
}

export interface ExecuteSpotlightTurnStreamOptions {
  turnId: string;
  stream: AsyncIterable<SpotlightTurnEvent>;
  signal?: AbortSignal;
  onEvent?: (event: SpotlightTurnEvent) => void | Promise<void>;
  onDelta?: (delta: string, itemId: string) => void;
  approveTool?: (request: {
    turnId: string;
    item: SpotlightToolCallItem;
    reason?: string;
  }) =>
    | boolean
    | SpotlightApprovalDecision
    | Promise<boolean | SpotlightApprovalDecision>;
  executeTool: (request: {
    turnId: string;
    item: SpotlightToolCallItem;
    reportProgress: (summary: string) => void;
    signal?: AbortSignal;
  }) => Promise<SpotlightTurnDriverToolResult>;
  afterToolExecuted?: (request: {
    turnId: string;
    item: SpotlightToolCallItem;
    result: SpotlightTurnDriverToolResult;
    signal?: AbortSignal;
  }) =>
    | Partial<
        Pick<
          HostToolResultRequest,
          | "uiContext"
          | "activeTools"
          | "scopeId"
          | "activeToolDelta"
          | "activeToolNames"
          | "activeToolRevision"
        >
      >
    | void
    | Promise<
        | Partial<
            Pick<
              HostToolResultRequest,
              | "uiContext"
              | "activeTools"
              | "scopeId"
              | "activeToolDelta"
              | "activeToolNames"
              | "activeToolRevision"
            >
          >
        | void
      >;
  onToolDenied?: (request: {
    turnId: string;
    item: SpotlightToolCallItem;
    reason: string;
  }) => void | Promise<void>;
  onApprovalError?: (request: {
    turnId: string;
    item: SpotlightToolCallItem;
    error: Error;
  }) => void | Promise<void>;
  answerQuestion?: (request: {
    turnId: string;
    item: SpotlightUserQuestionItem;
  }) => Promise<SpotlightUserQuestionAnswerEntry[]>;
  submitToolApproval: (
    turnId: string,
    approval: SpotlightToolApprovalRequest,
    signal?: AbortSignal,
  ) => Promise<SpotlightToolApprovalResponse>;
  submitToolProgress: (
    turnId: string,
    progress: HostToolProgressRequest,
    signal?: AbortSignal,
  ) => Promise<{ ok: true }>;
  submitToolResult: (
    turnId: string,
    result: HostToolResultRequest,
    signal?: AbortSignal,
  ) => Promise<HostToolResultResponse | { ok: true }>;
  submitUserQuestionAnswer?: (
    turnId: string,
    answer: SpotlightUserQuestionAnswerRequest,
    signal?: AbortSignal,
  ) => Promise<{ ok: true }>;
}

export interface ExecuteSpotlightTurnStreamResult {
  events: SpotlightTurnEvent[];
  items: SpotlightItem[];
  finalResponse: string;
  summary?: SpotlightTurnCompletedSummary;
  failedError?: { code?: string; message: string };
}

function isAbortLike(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof DOMException && error.name === "AbortError") return true;
  return error instanceof Error && error.name === "AbortError";
}

function normalizeApprovalDecision(
  raw: boolean | SpotlightApprovalDecision,
): SpotlightApprovalDecision {
  if (typeof raw === "boolean") {
    return { approved: raw };
  }
  return {
    approved: Boolean(raw?.approved),
    reason: raw?.reason,
  };
}

/**
 * Shared fail-closed client turn execution driver used by both framework-neutral
 * `SpotlightAppClient` and `@inupedia/spotlight-vue`.
 *
 * Security invariant:
 * - When `clientRequest.approvalRequired === true`, `executeTool` is NEVER
 *   invoked unless:
 *   1. local `approveTool` explicitly grants approval (`approved === true`), AND
 *   2. `submitToolApproval` succeeds over HTTP (`ack.ok === true && ack.status === "approved"`), AND
 *   3. `ack.inputDigest` matches `clientRequest.inputDigest` (when present).
 * - Any approval denial, digest mismatch, or HTTP/network error fails closed
 *   with ZERO browser tool executions.
 */
export async function executeSpotlightTurnStream(
  options: ExecuteSpotlightTurnStreamOptions,
): Promise<ExecuteSpotlightTurnStreamResult> {
  const { turnId, signal } = options;
  const events: SpotlightTurnEvent[] = [];
  const items = new Map<string, SpotlightItem>();
  const submittedToolCorrelations = new Set<string>();
  const submittedQuestionIds = new Set<string>();
  let finalResponse = "";
  let summary: SpotlightTurnCompletedSummary | undefined;
  let failedError: { code?: string; message: string } | undefined;

  for await (const event of options.stream) {
    events.push(event);
    await options.onEvent?.(event);

    if (event.type === "item.delta") {
      const existing = items.get(event.itemId);
      if (existing && existing.type === "agent_message") {
        items.set(event.itemId, {
          ...existing,
          text: `${existing.text}${event.delta}`,
        });
      } else if (!existing) {
        items.set(event.itemId, {
          id: event.itemId,
          type: "agent_message",
          text: event.delta,
          status: "in_progress",
          startedAt: event.at,
        });
      }
      options.onDelta?.(event.delta, event.itemId);
      continue;
    }

    if (
      event.type === "item.started" ||
      event.type === "item.updated" ||
      event.type === "item.completed"
    ) {
      items.set(event.item.id, structuredClone(event.item));

      if (
        event.item.type === "agent_message" &&
        event.type === "item.completed"
      ) {
        finalResponse = event.item.text;
      }

      if (
        (event.type === "item.started" || event.type === "item.updated") &&
        event.item.type === "tool_call" &&
        event.item.status === "waiting_for_client" &&
        event.item.clientRequest &&
        !submittedToolCorrelations.has(event.item.clientRequest.correlationId)
      ) {
        const clientRequest = event.item.clientRequest;
        const correlationId = clientRequest.correlationId;
        submittedToolCorrelations.add(correlationId);

        const approvalRequired = clientRequest.approvalRequired === true;
        if (approvalRequired) {
          let decision: SpotlightApprovalDecision = {
            approved: false,
            reason: "Tool execution requires approval, but no approval handler is configured.",
          };
          if (options.approveTool) {
            try {
              decision = normalizeApprovalDecision(
                await options.approveTool({
                  turnId,
                  item: event.item,
                  reason: clientRequest.approvalReason,
                }),
              );
            } catch (error) {
              if (isAbortLike(error, signal)) throw error;
              const err =
                error instanceof Error ? error : new Error(String(error));
              decision = {
                approved: false,
                reason: `Local approval callback failed: ${err.message}`,
              };
            }
          }

          if (!clientRequest.inputDigest) {
            const err = new Error(
              "Missing inputDigest on approval-gated tool call; refusing to execute client tool.",
            );
            await options.onApprovalError?.({
              turnId,
              item: event.item,
              error: err,
            });
            throw err;
          }

          let ack: SpotlightToolApprovalResponse;
          try {
            ack = await options.submitToolApproval(
              turnId,
              {
                correlationId,
                approved: decision.approved,
                reason: decision.reason,
                inputDigest: clientRequest.inputDigest,
              },
              signal,
            );
          } catch (error) {
            if (isAbortLike(error, signal)) throw error;
            const err =
              error instanceof Error
                ? error
                : new Error(`Approval verification failed: ${String(error)}`);
            await options.onApprovalError?.({
              turnId,
              item: event.item,
              error: err,
            });
            throw err;
          }

          if (!decision.approved || ack.status === "denied") {
            await options.onToolDenied?.({
              turnId,
              item: event.item,
              reason:
                decision.reason || "Tool execution was not approved by user.",
            });
            continue;
          }

          const digestMismatch = ack.inputDigest !== clientRequest.inputDigest;
          if (ack?.ok !== true || ack.status !== "approved" || digestMismatch) {
            const err = new Error(
              digestMismatch
                ? "Approval input digest mismatch; refusing to execute client tool."
                : "Server did not return a complete approved receipt; refusing to execute client tool.",
            );
            await options.onApprovalError?.({
              turnId,
              item: event.item,
              error: err,
            });
            throw err;
          }
        }

        const reportProgress = (summaryText: string) => {
          const clean = summaryText.trim();
          if (!clean) return;
          void options
            .submitToolProgress(
              turnId,
              {
                correlationId,
                summary: clean,
              },
              signal,
            )
            .catch(() => undefined);
        };

        const execResult = await options.executeTool({
          turnId,
          item: event.item,
          reportProgress,
          signal,
        });

        const refreshed = await options.afterToolExecuted?.({
          turnId,
          item: event.item,
          result: execResult,
          signal,
        });

        await options.submitToolResult(
          turnId,
          {
            correlationId,
            success: execResult.success,
            output: execResult.output,
            error: execResult.error,
            errorCode: execResult.errorCode,
            trace: execResult.trace,
            uiContext: refreshed?.uiContext ?? execResult.uiContext,
            activeTools: refreshed?.activeTools ?? execResult.activeTools,
            scopeId: refreshed?.scopeId ?? execResult.scopeId,
            activeToolDelta:
              refreshed?.activeToolDelta ?? execResult.activeToolDelta,
            activeToolNames:
              refreshed?.activeToolNames ?? execResult.activeToolNames,
            activeToolRevision:
              refreshed?.activeToolRevision ?? execResult.activeToolRevision,
          },
          signal,
        );
        continue;
      }

      if (
        (event.type === "item.started" || event.type === "item.updated") &&
        event.item.type === "user_question" &&
        event.item.status === "waiting_for_client" &&
        options.answerQuestion &&
        options.submitUserQuestionAnswer &&
        !submittedQuestionIds.has(event.item.requestId)
      ) {
        submittedQuestionIds.add(event.item.requestId);
        const answers = await options.answerQuestion({
          turnId,
          item: event.item,
        });
        await options.submitUserQuestionAnswer(
          turnId,
          {
            requestId: event.item.requestId,
            answers,
          },
          signal,
        );
      }
      continue;
    }

    if (event.type === "turn.completed") {
      if (event.finalResponse) {
        finalResponse = event.finalResponse;
      }
      summary = event.summary;
    } else if (event.type === "turn.failed") {
      failedError = event.error;
    }
  }

  return {
    events,
    items: [...items.values()],
    finalResponse,
    summary,
    failedError,
  };
}
