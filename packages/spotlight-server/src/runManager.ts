import { createHash } from "node:crypto";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { BaseCheckpointSaver, BaseStore } from "@langchain/langgraph";
import type {
  AgentUiContext,
  CreateRunRequest,
  HostToolResultRequest,
  SpotlightActiveRun,
  SpotlightRunStatus,
  SpotlightRunSummary,
  SpotlightToolApprovalRequest,
  SpotlightTurnEvent,
  ToolTraceEvent,
} from "@inupedia/spotlight-protocol";
import {
  CAPABILITY_SECURITY_LIMITS_V1,
  deriveToolTier,
  isToolTierReplaySafe,
} from "@inupedia/spotlight-protocol";
import type {
  HostActionBridge,
  HostActionCall,
  IntentDecision,
  ProjectPack,
  RunAuthContext,
  RunContext,
  SpotlightToolCallInfo,
} from "./contracts.js";
import {
  compileSpotlightGraph,
  publicRouteFromLane,
  workflowRunnableConfig,
} from "./graph.js";
import type { SpotlightGraphToolEvent } from "./graph.js";
import {
  buildSessionContext,
  initialMessagesForRun,
} from "./workflow/sessionContext.js";
import { initialRuntimeState } from "./workflow/state.js";
import { SPOKEN_BRIEFING_SKILL_NAME } from "./workflow/spokenBriefingSkill.js";
import type { IntentRouter } from "./router.js";
import type { SpotlightDurableState } from "./durableState.js";
import { SpotlightLifecycleProjector } from "./lifecycleAdapter.js";
import { SpotlightPolicyEngine } from "./policy.js";
import {
  prepareRunContext,
  structuredOutputQuestion,
  validateStructuredOutput,
  type SpotlightContextMetrics,
} from "./contextBudget.js";

export type SpotlightServerRunEventBody =
  | {
      type: "turn_transition";
      at: number;
      turnId: string;
      phase: string;
      summary?: string;
      matchedSkillNames?: string[];
    }
  | {
      type: "assistant_delta";
      at: number;
      iteration: number;
      delta: string;
    }
  | { type: "assistant_response"; at: number; iteration: number; content: string }
  | {
      type: "voice_sentence";
      at: number;
      index: number;
      text: string;
      generation?: number;
    }
  | {
      type: "run_status";
      at: number;
      runId: string;
      status: SpotlightRunStatus;
      detail?: string;
    }
  | {
      type: "host_action_request";
      at: number;
      iteration: number;
      request: {
        correlationId: string;
        call: HostActionCall;
        /** >1 means this call is being re-dispatched after a lost connection. */
        dispatch: number;
        inputDigest?: string;
        approvalRequired?: boolean;
        approvalReason?: string;
        approvalPending?: boolean;
      };
    }
  | {
      type: "tool_start";
      at: number;
      iteration: number;
      call: SpotlightToolCallInfo;
    }
  | {
      type: "tool_progress";
      at: number;
      iteration: number;
      call: SpotlightToolCallInfo;
      summary: string;
    }
  | {
      type: "tool_result";
      at: number;
      iteration: number;
      result: {
        call: SpotlightToolCallInfo;
        success: boolean;
        summary: string;
        output?: unknown;
        error?: string;
        trace: ToolTraceEvent[];
      };
    }
  | {
      type: "run_completed";
      at: number;
      runId: string;
      turnId: string;
      assistantReply: string;
      commandName: string | null;
      stopReason: string;
      failureClass: null;
      elapsedMs: number;
      summary: SpotlightRunSummary;
    }
  | { type: "run_error"; at: number; runId: string; error: string };

export type SpotlightServerRunEvent = SpotlightServerRunEventBody & {
  seq: number;
};

type RunRequest = CreateRunRequest & {
  clientToolManifest?: RunContext["request"]["clientToolManifest"];
  frontendBuildId?: string;
  auth?: RunAuthContext;
};

type RunSubscriber = (event: SpotlightServerRunEvent) => void;
type TurnSubscriber = (event: SpotlightTurnEvent) => void;

interface PendingHostAction {
  correlationId: string;
  call: HostActionCall;
  inputDigest: string;
  resolve: (result: HostToolResultRequest) => void;
  reject: (error: Error) => void;
  /** Milliseconds elapsed while a browser was actually attached. */
  connectedMs: number;
  startedAt: number;
  dispatches: number;
  replaySafe: boolean;
  approvalRequired: boolean;
  approvalGranted: boolean;
  approvalReason?: string;
}

interface RunState {
  id: string;
  sessionId: string | null;
  subjectId?: string;
  request: RunRequest;
  events: SpotlightServerRunEvent[];
  turnEvents: SpotlightTurnEvent[];
  projector: SpotlightLifecycleProjector;
  subscribers: Set<RunSubscriber>;
  turnSubscribers: Set<TurnSubscriber>;
  pending: Map<string, PendingHostAction>;
  controller: AbortController;
  status: SpotlightRunStatus;
  observed: AgentUiContext | undefined;
  startedAt: number;
  seq: number;
  step: number;
  toolCalls: number;
  hostDispatches: number;
  hostRedispatches: number;
  matchedSkillNames: string[];
  watchdog: NodeJS.Timeout | null;
  contextMetrics: SpotlightContextMetrics;
  outputCharacters: number;
  assistantResponseEmitted: boolean;
  actualInputTokens: number;
  actualOutputTokens: number;
  hasActualUsage: boolean;
}

export interface RunManagerOptions {
  project: ProjectPack;
  model: BaseChatModel;
  router: IntentRouter;
  /** Create request-scoped models for a frontend-selected model. */
  modelsForRun?: (modelId: string) => {
    model: BaseChatModel;
    router: IntentRouter;
  };
  checkpointer: BaseCheckpointSaver;
  store: BaseStore;
  /** Budget for a host call while a browser is attached. */
  hostActionTimeoutMs?: number;
  /** Total wall-clock budget for a host call, including time spent disconnected. */
  hostActionMaxWaitMs?: number;
  runTtlMs?: number;
  durableState?: SpotlightDurableState;
  maxContextCharacters?: number;
  /** When true, require explicit POST /v1/turns/:turnId/approvals before accepting risky tool results. */
  enforceServerApprovals?: boolean;
}

const HOST_WATCHDOG_TICK_MS = 500;
const MAX_REMEMBERED_EXPIRED_RUNS = 1_000;

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function computeInputDigest(input: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalJson(input)).digest("hex")}`;
}

function estimateTokensCjkAware(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    }
  }
  const nonCjk = Math.max(0, text.length - cjk);
  return Math.ceil(cjk * 1.1 + nonCjk / 4);
}

function boundJsonBytes<T>(
  value: T,
  maxBytes: number,
  fallback: (bytes: number) => T,
): T {
  if (value === undefined) return value;
  try {
    const serialized = JSON.stringify(value);
    const bytes = Buffer.byteLength(serialized, "utf8");
    if (bytes <= maxBytes) return value;
    return fallback(bytes);
  } catch {
    return value;
  }
}

export class RunManager {
  private readonly runs = new Map<string, RunState>();
  private readonly runsBySession = new Map<string, Set<string>>();
  /** Ids of runs that finished and aged out, so the API can answer 410 not 404. */
  private readonly expired = new Set<string>();
  private readonly policy = new SpotlightPolicyEngine();

  constructor(private readonly options: RunManagerOptions) {}

  listServerToolNames(): string[] {
    return [
      "skill.invoke",
      "knowledge.answer",
      "knowledge.searchWeb",
      "project_knowledge_search",
      "web_search",
      ...this.options.project.serverTools.map((tool) => tool.name),
    ];
  }

  providerIds(): { knowledge: string | null; webSearch: string | null } {
    return {
      knowledge: this.options.project.knowledgeProvider?.id ?? null,
      webSearch: this.options.project.webSearchProvider?.id ?? null,
    };
  }

  async checkReadiness(signal?: AbortSignal): Promise<{
    ok: boolean;
    checks: {
      durableState: { ok: boolean };
      knowledge: { ok: boolean; provider: string | null; detail?: string };
      webSearch: { ok: boolean; provider: string | null; detail?: string };
    };
  }> {
    const durableOk = this.options.durableState
      ? this.options.durableState.isHealthy()
      : true;
    const knowledgeProvider = this.options.project.knowledgeProvider;
    const webProvider = this.options.project.webSearchProvider;

    const [knowledgeCheck, webCheck] = await Promise.all([
      knowledgeProvider?.checkReady
        ? knowledgeProvider
            .checkReady(signal)
            .catch((err) => ({
              ok: false,
              detail: err instanceof Error ? err.message : String(err),
            }))
        : Promise.resolve({
            ok: true,
            detail: knowledgeProvider ? "configured" : "unconfigured",
          }),
      webProvider?.checkReady
        ? webProvider
            .checkReady(signal)
            .catch((err) => ({
              ok: false,
              detail: err instanceof Error ? err.message : String(err),
            }))
        : Promise.resolve({
            ok: true,
            detail: webProvider ? "configured" : "unconfigured",
          }),
    ]);

    const ok = durableOk && knowledgeCheck.ok && webCheck.ok;
    return {
      ok,
      checks: {
        durableState: { ok: durableOk },
        knowledge: {
          ok: knowledgeCheck.ok,
          provider: knowledgeProvider?.id ?? null,
          ...(knowledgeCheck.detail ? { detail: knowledgeCheck.detail } : {}),
        },
        webSearch: {
          ok: webCheck.ok,
          provider: webProvider?.id ?? null,
          ...(webCheck.detail ? { detail: webCheck.detail } : {}),
        },
      },
    };
  }

  async forkThreadCheckpoint(
    sourceThreadId: string,
    targetThreadId: string,
  ): Promise<void> {
    const projectId = this.options.project.projectId;
    const sourceKey = `${projectId}:${sourceThreadId}`;
    const targetKey = `${projectId}:${targetThreadId}`;
    try {
      const tuple = await this.options.checkpointer.getTuple({
        configurable: { thread_id: sourceKey },
      });
      if (!tuple?.checkpoint) return;
      await this.options.checkpointer.put(
        { configurable: { thread_id: targetKey } },
        structuredClone(tuple.checkpoint),
        structuredClone(tuple.metadata ?? { source: "fork", step: 0, parents: {} }),
        {},
      );
    } catch {
      // Checkpointer backends that do not support synthetic puts degrade gracefully.
    }
  }

  createRun(request: RunRequest): { id: string } {
    const prepared = prepareRunContext(
      request,
      this.options.maxContextCharacters,
    );
    request = prepared.request;
    const id = crypto.randomUUID();
    const sessionId = request.sessionId?.trim() || null;
    const startedAt = Date.now();
    const projector = new SpotlightLifecycleProjector(
      sessionId ?? id,
      id,
      startedAt,
      request.skills,
    );
    const startEvent = projector.startEvent();
    const run: RunState = {
      id,
      sessionId,
      subjectId: request.auth?.subjectId,
      request,
      events: [],
      turnEvents: [startEvent],
      projector,
      subscribers: new Set(),
      turnSubscribers: new Set(),
      pending: new Map(),
      controller: new AbortController(),
      status: "running",
      observed: request.uiContext,
      startedAt,
      seq: 0,
      step: 0,
      toolCalls: 0,
      hostDispatches: 0,
      hostRedispatches: 0,
      matchedSkillNames: [],
      watchdog: null,
      contextMetrics: prepared.metrics,
      outputCharacters: 0,
      assistantResponseEmitted: false,
      actualInputTokens: 0,
      actualOutputTokens: 0,
      hasActualUsage: false,
    };
    this.runs.set(id, run);
    if (sessionId) {
      const bucket = this.runsBySession.get(sessionId) ?? new Set<string>();
      bucket.add(id);
      this.runsBySession.set(sessionId, bucket);
    }
    if (sessionId) {
      const { auth: _auth, ...storableRequest } = request;
      this.options.durableState?.startTurn(
        {
          id,
          threadId: sessionId,
          request: structuredClone(storableRequest),
          startedAt: run.startedAt,
          status: "in_progress",
          events: [],
          canonicalEvents: [startEvent],
        },
        run.subjectId,
      );
    }
    queueMicrotask(() => void this.execute(run));
    return { id };
  }

  getRun(id: string): RunState | undefined {
    return this.runs.get(id);
  }

  /** True when the run existed but its retention window has passed. */
  isExpired(id: string): boolean {
    return this.expired.has(id);
  }

  activeRunsForSession(sessionId: string): SpotlightActiveRun[] {
    const ids = this.runsBySession.get(sessionId);
    if (!ids) return [];
    const active: SpotlightActiveRun[] = [];
    for (const id of ids) {
      const run = this.runs.get(id);
      if (!run || isTerminalStatus(run.status)) continue;
      active.push({
        runId: run.id,
        status: run.status,
        startedAt: run.startedAt,
        lastEventSeq: run.seq,
      });
    }
    return active.sort((a, b) => a.startedAt - b.startedAt);
  }

  /**
   * Attach a legacy `/v1/runs` listener and replay everything after `afterSeq`.
   */
  subscribe(
    id: string,
    listener: RunSubscriber,
    afterSeq = 0,
  ): (() => void) | null {
    const run = this.runs.get(id);
    if (!run) return null;
    for (const event of run.events) {
      if (event.seq <= afterSeq) continue;
      if (this.isOutstandingHostRequest(run, event)) continue;
      listener(event);
    }
    if (isTerminalStatus(run.status)) return () => undefined;
    run.subscribers.add(listener);
    this.redispatchPendingHostActions(run);
    return () => {
      run.subscribers.delete(listener);
      this.noteConnectionLoss(run);
    };
  }

  /**
   * Attach a canonical `/v1/turns/:turnId/events` listener.
   *
   * Replays from the single authoritative `run.turnEvents` log with immutable
   * monotonic `seq` numbers, skipping superseded `waiting_for_client` snapshots
   * for still-pending calls without shifting sequence numbers. Any re-dispatched
   * pending call gets a strictly greater `seq`, eliminating reconnect deadlocks.
   */
  subscribeTurn(
    id: string,
    listener: TurnSubscriber,
    afterSeq = 0,
  ): (() => void) | null {
    const run = this.runs.get(id);
    if (!run) return null;
    for (const event of run.turnEvents) {
      if (event.seq <= afterSeq) continue;
      if (this.isOutstandingTurnHostRequest(run, event)) continue;
      listener(event);
    }
    if (isTerminalStatus(run.status)) return () => undefined;
    run.turnSubscribers.add(listener);
    this.redispatchPendingHostActions(run);
    return () => {
      run.turnSubscribers.delete(listener);
      this.noteConnectionLoss(run);
    };
  }

  private isOutstandingHostRequest(
    run: RunState,
    event: SpotlightServerRunEvent,
  ): boolean {
    return (
      event.type === "host_action_request" &&
      run.pending.has(event.request.correlationId)
    );
  }

  private isOutstandingTurnHostRequest(
    run: RunState,
    event: SpotlightTurnEvent,
  ): boolean {
    return (
      (event.type === "item.started" || event.type === "item.updated") &&
      event.item.type === "tool_call" &&
      event.item.status === "waiting_for_client" &&
      Boolean(event.item.clientRequest?.correlationId) &&
      run.pending.has(event.item.clientRequest!.correlationId)
    );
  }

  private emit(run: RunState, body: SpotlightServerRunEventBody): void {
    run.seq += 1;
    const event = { ...body, seq: run.seq } as SpotlightServerRunEvent;
    run.events.push(event);
    this.options.durableState?.appendTurnEvent(run.id, event);
    for (const listener of run.subscribers) listener(event);

    const projected = run.projector.project(event);
    for (const turnEvent of projected) {
      run.turnEvents.push(turnEvent);
      this.options.durableState?.appendCanonicalTurnEvent(run.id, turnEvent);
      for (const listener of run.turnSubscribers) listener(turnEvent);
    }
  }

  private setStatus(
    run: RunState,
    status: SpotlightRunStatus,
    detail?: string,
  ): void {
    if (run.status === status || isTerminalStatus(run.status)) return;
    run.status = status;
    this.emit(run, {
      type: "run_status",
      at: Date.now(),
      runId: run.id,
      status,
      detail,
    });
  }

  private finish(run: RunState, body: SpotlightServerRunEventBody): void {
    if (isTerminalStatus(run.status)) return;
    run.status = body.type === "run_completed" ? "completed" : "failed";
    this.stopWatchdog(run);
    for (const pending of run.pending.values()) {
      pending.reject(new Error("Run finished before the host replied"));
    }
    run.pending.clear();
    this.emit(run, body);
    this.options.durableState?.finishTurn(
      run.id,
      body.type === "run_completed" ? "completed" : "failed",
      body.type === "run_completed" ? body.assistantReply : undefined,
    );
    const timer = setTimeout(
      () => this.retire(run),
      this.options.runTtlMs ?? 10 * 60_000,
    );
    timer.unref();
  }

  private retire(run: RunState): void {
    this.runs.delete(run.id);
    if (run.sessionId) {
      const bucket = this.runsBySession.get(run.sessionId);
      bucket?.delete(run.id);
      if (bucket && bucket.size === 0) this.runsBySession.delete(run.sessionId);
    }
    if (this.expired.size >= MAX_REMEMBERED_EXPIRED_RUNS) {
      const oldest = this.expired.values().next().value;
      if (oldest) this.expired.delete(oldest);
    }
    this.expired.add(run.id);
  }

  private hostBridge(run: RunState): HostActionBridge {
    return {
      request: (call) =>
        new Promise<HostToolResultRequest>((resolve, reject) => {
          const descriptor = run.request.clientToolManifest?.tools.find(
            (tool) => tool.name === call.name,
          );
          if (!descriptor) {
            reject(new Error(`TOOL_NOT_REGISTERED: ${call.name}`));
            return;
          }
          const decision = this.policy.evaluate(descriptor, run.request.policy);
          if (decision.action === "deny") {
            reject(new Error(`TOOL_POLICY_DENIED: ${decision.reason}`));
            return;
          }
          const correlationId = crypto.randomUUID();
          const inputDigest = computeInputDigest(call.input);
          const approvalRequired = decision.action === "require_approval";
          const approvalReason =
            decision.action === "require_approval" ? decision.reason : undefined;
          if (approvalRequired) {
            this.options.durableState?.recordToolApprovalPending({
              turnId: run.id,
              correlationId,
              toolName: call.name,
              inputDigest,
              reason: approvalReason,
            });
          }
          run.pending.set(correlationId, {
            correlationId,
            call,
            inputDigest,
            resolve,
            reject,
            connectedMs: 0,
            startedAt: Date.now(),
            dispatches: 0,
            replaySafe: isToolTierReplaySafe(deriveToolTier(descriptor)),
            approvalRequired,
            approvalGranted: !approvalRequired,
            approvalReason,
          });
          this.startWatchdog(run);
          this.dispatchHostAction(run, correlationId);
        }),
    };
  }

  private dispatchHostAction(run: RunState, correlationId: string): void {
    const pending = run.pending.get(correlationId);
    if (!pending) return;
    pending.dispatches += 1;
    run.hostDispatches += 1;
    if (pending.dispatches > 1) run.hostRedispatches += 1;
    this.emit(run, {
      type: "host_action_request",
      at: Date.now(),
      iteration: run.step,
      request: {
        correlationId,
        call: pending.call,
        dispatch: pending.dispatches,
        inputDigest: pending.inputDigest,
        approvalRequired: pending.approvalRequired,
        approvalReason: pending.approvalReason,
        approvalPending: pending.approvalRequired && !pending.approvalGranted,
      },
    });
  }

  /**
   * Re-send outstanding replay-safe calls to a browser that just (re)connected.
   */
  private redispatchPendingHostActions(run: RunState): void {
    if (run.pending.size === 0) return;
    if (run.status === "waiting_for_host") {
      this.setStatus(
        run,
        "running",
        "浏览器已重新连接，正在重发未完成的页面调用。",
      );
    }
    for (const pending of run.pending.values()) {
      if (pending.dispatches === 0) continue;
      if (!pending.replaySafe) continue;
      this.dispatchHostAction(run, pending.correlationId);
    }
  }

  private hasActiveSubscribers(run: RunState): boolean {
    return run.subscribers.size > 0 || run.turnSubscribers.size > 0;
  }

  private noteConnectionLoss(run: RunState): void {
    if (this.hasActiveSubscribers(run) || run.pending.size === 0) return;
    this.setStatus(
      run,
      "waiting_for_host",
      "浏览器连接已断开，正在等待重新连接后继续。",
    );
  }

  private startWatchdog(run: RunState): void {
    if (run.watchdog) return;
    const connectedBudget = this.options.hostActionTimeoutMs ?? 30_000;
    const totalBudget = this.options.hostActionMaxWaitMs ?? 180_000;
    const timer = setInterval(() => {
      if (run.pending.size === 0) {
        this.stopWatchdog(run);
        return;
      }
      const attached = this.hasActiveSubscribers(run);
      const now = Date.now();
      for (const pending of [...run.pending.values()]) {
        if (attached) pending.connectedMs += HOST_WATCHDOG_TICK_MS;
        const failure =
          attached && pending.connectedMs >= connectedBudget
            ? `Client tool timed out: ${pending.call.name}`
            : now - pending.startedAt >= totalBudget
              ? `Browser never came back for: ${pending.call.name}`
              : null;
        if (!failure) continue;
        run.pending.delete(pending.correlationId);
        pending.reject(new Error(failure));
      }
      if (run.pending.size === 0) this.stopWatchdog(run);
    }, HOST_WATCHDOG_TICK_MS);
    timer.unref();
    run.watchdog = timer;
  }

  private stopWatchdog(run: RunState): void {
    if (!run.watchdog) return;
    clearInterval(run.watchdog);
    run.watchdog = null;
  }

  decideHostApproval(
    runId: string,
    request: SpotlightToolApprovalRequest,
    decidedBy?: string,
  ):
    | { ok: true; status: "approved" | "denied"; inputDigest: string }
    | { ok: false; code: "CLIENT_TOOL_CALL_NOT_FOUND" | "APPROVAL_INPUT_DIGEST_MISMATCH" } {
    const run = this.runs.get(runId);
    const pending = run?.pending.get(request.correlationId);
    if (!run || !pending) {
      return { ok: false, code: "CLIENT_TOOL_CALL_NOT_FOUND" };
    }
    if (request.inputDigest && request.inputDigest !== pending.inputDigest) {
      return { ok: false, code: "APPROVAL_INPUT_DIGEST_MISMATCH" };
    }
    this.options.durableState?.decideToolApproval({
      turnId: runId,
      correlationId: request.correlationId,
      approved: request.approved,
      inputDigest: pending.inputDigest,
      decidedBy,
      reason: request.reason,
    });
    if (!request.approved) {
      run.pending.delete(request.correlationId);
      if (run.pending.size === 0) this.stopWatchdog(run);
      pending.resolve({
        correlationId: request.correlationId,
        success: false,
        error: request.reason || "Tool execution was denied by user approval.",
        errorCode: "TOOL_APPROVAL_REQUIRED",
      });
      return { ok: true, status: "denied", inputDigest: pending.inputDigest };
    }
    pending.approvalGranted = true;
    return { ok: true, status: "approved", inputDigest: pending.inputDigest };
  }

  reportHostProgress(
    runId: string,
    correlationId: string,
    summary: string,
  ): boolean {
    const run = this.runs.get(runId);
    const pending = run?.pending.get(correlationId);
    const trimmed = summary?.trim();
    if (!run || !pending || !trimmed) return false;
    pending.connectedMs = 0; // Reset idle timer while host actively reports progress.
    this.emit(run, {
      type: "tool_progress",
      at: Date.now(),
      iteration: run.step,
      call: { ...pending.call, target: "browser" },
      summary: trimmed.slice(0, 500),
    });
    return true;
  }

  completeHostAction(runId: string, result: HostToolResultRequest): boolean {
    const run = this.runs.get(runId);
    const pending = run?.pending.get(result.correlationId);
    if (!run || !pending) return false;
    if (
      this.options.enforceServerApprovals &&
      pending.approvalRequired &&
      !pending.approvalGranted &&
      result.success
    ) {
      return false;
    }
    run.pending.delete(result.correlationId);
    if (run.pending.size === 0) this.stopWatchdog(run);

    const sanitizedResult: HostToolResultRequest = {
      ...result,
      output: boundJsonBytes(
        result.output,
        CAPABILITY_SECURITY_LIMITS_V1.maxToolOutputBytes,
        (bytes) => ({
          truncated: true,
          message: `Tool output exceeded ${CAPABILITY_SECURITY_LIMITS_V1.maxToolOutputBytes} bytes (${bytes} bytes) and was truncated.`,
        }),
      ),
      uiContext: result.uiContext
        ? boundJsonBytes(
            result.uiContext,
            CAPABILITY_SECURITY_LIMITS_V1.maxObservedStateBytes,
            () => ({
              _truncated: true,
              routePath: (result.uiContext as Record<string, unknown>).routePath,
              sceneLevel: (result.uiContext as Record<string, unknown>).sceneLevel,
            }),
          )
        : undefined,
    };

    if (sanitizedResult.uiContext) run.observed = sanitizedResult.uiContext;
    if (run.status === "waiting_for_host") this.setStatus(run, "running");
    pending.resolve(sanitizedResult);
    return true;
  }

  cancelRun(id: string): boolean {
    const run = this.runs.get(id);
    if (!run || isTerminalStatus(run.status)) return false;
    run.controller.abort(new Error("Run cancelled"));
    this.stopWatchdog(run);
    for (const pending of run.pending.values()) {
      pending.reject(new Error("Run cancelled"));
    }
    run.pending.clear();
    run.status = "cancelled";
    this.options.durableState?.finishTurn(run.id, "interrupted");
    return true;
  }

  private runSummary(run: RunState): SpotlightRunSummary {
    const estimatedOutput = estimateTokensCjkAware(
      "x".repeat(run.outputCharacters),
    );
    const inputTokens = run.hasActualUsage
      ? run.actualInputTokens
      : run.contextMetrics.estimatedInputTokens;
    const outputTokens = run.hasActualUsage
      ? run.actualOutputTokens
      : estimatedOutput;
    return {
      steps: run.step,
      toolCalls: run.toolCalls,
      hostDispatches: run.hostDispatches,
      hostRedispatches: run.hostRedispatches,
      elapsedMs: Date.now() - run.startedAt,
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      contextCharacters: run.contextMetrics.characters,
      contextCompacted: run.contextMetrics.compacted,
    };
  }

  private async execute(run: RunState): Promise<void> {
    const startedAt = run.startedAt;
    const turnId = crypto.randomUUID();
    this.emit(run, {
      type: "turn_transition",
      at: Date.now(),
      turnId,
      phase: "routing",
      summary: "正在识别本次请求属于知识问答、页面操作，还是需要补充信息。",
    });
    try {
      const context: RunContext = {
        request: run.request,
        runId: run.id,
        project: this.options.project,
        host: this.hostBridge(run),
        signal: run.controller.signal,
        auth: run.request.auth,
        observed: () => run.observed,
      };
      const graphOptions = {
        ...this.options,
        ...(run.request.model && this.options.modelsForRun
          ? this.options.modelsForRun(run.request.model)
          : {}),
        knowledgeSoftTimeoutMs: this.options.project.knowledgeSoftTimeoutMs,
        onPhase: (phase: string, summary: string) =>
          this.emit(run, {
            type: "turn_transition" as const,
            at: Date.now(),
            turnId,
            phase,
            summary,
            matchedSkillNames:
              phase === "router_done"
                ? run.matchedSkillNames
                : phase === "voice_speak_start"
                  ? [SPOKEN_BRIEFING_SKILL_NAME]
                  : undefined,
          }),
        onDecision: (decision: IntentDecision) => {
          run.matchedSkillNames = [...(decision.matchedSkillNames ?? [])];
        },
        onAssistantDelta: (delta: string) => {
          if (!delta) return;
          this.emit(run, {
            type: "assistant_delta",
            at: Date.now(),
            iteration: run.step,
            delta,
          });
        },
        onAssistantFinal: (content: string) => {
          // Emit the screen answer immediately before voice_briefing runs so
          // voice rewriting never blocks on-screen display.
          if (run.assistantResponseEmitted || run.request.outputSchema) return;
          run.assistantResponseEmitted = true;
          run.outputCharacters = content.length;
          this.emit(run, {
            type: "assistant_response",
            at: Date.now(),
            iteration: run.step,
            content,
          });
        },
        onUsage: (usage: {
          inputTokens?: number;
          outputTokens?: number;
          totalTokens?: number;
        }) => {
          if (
            typeof usage.inputTokens === "number" ||
            typeof usage.outputTokens === "number"
          ) {
            run.hasActualUsage = true;
            run.actualInputTokens += usage.inputTokens ?? 0;
            run.actualOutputTokens += usage.outputTokens ?? 0;
          }
        },
        onTool: (event: SpotlightGraphToolEvent) => {
          if (event.type === "tool_start") {
            run.step += 1;
            run.toolCalls += 1;
            this.emit(run, {
              type: "tool_start",
              at: Date.now(),
              iteration: run.step,
              call: event.call,
            });
            return;
          }
          if (event.type === "tool_progress") {
            this.emit(run, {
              type: "tool_progress",
              at: Date.now(),
              iteration: run.step,
              call: event.call,
              summary: event.summary,
            });
            return;
          }
          this.emit(run, {
            type: "tool_result",
            at: Date.now(),
            iteration: run.step,
            result: {
              ...event.result,
              trace: event.result.trace ?? [],
            },
          });
        },
        onVoiceSentence: (sentence: {
          index: number;
          text: string;
          generation?: number;
        }) =>
          this.emit(run, {
            type: "voice_sentence" as const,
            at: Date.now(),
            ...sentence,
          }),
      };
      const graph = compileSpotlightGraph(context, graphOptions);
      const runConfig = {
        ...workflowRunnableConfig(context),
        streamMode: ["custom"] as ["custom"],
      };

      const sessionContext = buildSessionContext(run.request);
      const priorState = await graph.getState(runConfig);
      const checkpointMessageCount = priorState?.values?.messages?.length ?? 0;
      const messages = initialMessagesForRun(
        structuredOutputQuestion(
          run.request.userQuestion,
          run.request.outputSchema,
        ),
        sessionContext,
        checkpointMessageCount,
      );

      const stream = await graph.stream(
        initialRuntimeState(run.request.userQuestion, messages),
        runConfig,
      );
      for await (const _chunk of stream) {
        // Custom stream events are also mirrored through onPhase/onTool.
      }
      const values = (await graph.getState(runConfig)).values;
      const result = {
        route: publicRouteFromLane(
          values.lane,
          values.invokedClientTools ?? [],
        ),
        assistantReply: validateStructuredOutput(
          values.assistantReply,
          run.request.outputSchema,
        ),
        decision: values.decision,
        invokedClientTools: values.invokedClientTools ?? [],
      };

      run.outputCharacters = result.assistantReply.length;
      if (!run.assistantResponseEmitted) {
        run.assistantResponseEmitted = true;
        this.emit(run, {
          type: "assistant_response",
          at: Date.now(),
          iteration: run.step,
          content: result.assistantReply,
        });
      }
      this.finish(run, {
        type: "run_completed",
        at: Date.now(),
        runId: run.id,
        turnId,
        assistantReply: result.assistantReply,
        commandName: result.invokedClientTools.at(-1) ?? null,
        stopReason: result.route,
        failureClass: null,
        elapsedMs: Date.now() - startedAt,
        summary: this.runSummary(run),
      });
    } catch (error) {
      this.finish(run, {
        type: "run_error",
        at: Date.now(),
        runId: run.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

function isTerminalStatus(status: SpotlightRunStatus): boolean {
  return (
    status === "completed" || status === "failed" || status === "cancelled"
  );
}
