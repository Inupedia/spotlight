import { createHash } from "node:crypto";
import { createUserMessage, type LlmAdapter } from "@deepseek-ai/dsh-llm";
import {
  CAPABILITY_SECURITY_LIMITS_V1,
  deriveToolTier,
  isToolTierReplaySafe,
  validateJsonSchemaValue,
  type AgentUiContext,
  type CreateRunRequest,
  type FrontendToolDescriptorV1,
  type HostToolResultRequest,
  type SpotlightActionCardAction,
  type SpotlightActiveRun,
  type SpotlightRunStatus,
  type SpotlightRunSummary,
  type SpotlightToolApprovalRequest,
  type SpotlightTurnEvent,
  type SpotlightUserQuestionAnswerEntry,
  type SpotlightUserQuestionAnswerRequest,
  type SpotlightUserQuestionPrompt,
  type ToolTraceEvent,
} from "@inupedia/spotlight-protocol";
import type {
  HostActionBridge,
  HostActionCall,
  ProjectPack,
  RunAuthContext,
  RunContext,
  SpotlightToolCallInfo,
} from "./contracts.js";
import type { SpotlightDurableState } from "./durableState.js";
import { SpotlightLifecycleProjector } from "./lifecycleAdapter.js";
import { SpotlightPolicyEngine } from "./policy.js";
import {
  assertRegisterableClientTools,
  isMemoryReadEnabled,
} from "./safety.js";
import { prepareRunSkills } from "./skills.js";
import {
  SPOTLIGHT_DSH_PROVIDER,
  SpotlightDshRuntime,
  type SpotlightModelConfig,
  SpotlightPreferenceStore,
  SpotlightFrontendContextController,
  SpotlightFrontendToolsController,
  SpotlightInteractionController,
  SpotlightKnowledgeController,
  SpotlightSkillScopeController,
} from "./dsh/index.js";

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
      type: "skill_used";
      at: number;
      skill: string;
      displayName: string;
      source: "model" | "user" | "router";
    }
  | {
      type: "assistant_delta";
      at: number;
      iteration: number;
      delta: string;
    }
  | {
      type: "assistant_response";
      at: number;
      iteration: number;
      content: string;
    }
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
      type: "user_question_request";
      at: number;
      requestId: string;
      questions: SpotlightUserQuestionPrompt[];
    }
  | {
      type: "user_question_answered";
      at: number;
      requestId: string;
      answers: SpotlightUserQuestionAnswerEntry[];
    }
  | {
      type: "action_card";
      at: number;
      cardId: string;
      title: string;
      description?: string;
      actions: SpotlightActionCardAction[];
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

interface PendingUserQuestion {
  requestId: string;
  questions: SpotlightUserQuestionPrompt[];
  resolve: (answers: SpotlightUserQuestionAnswerEntry[]) => void;
  reject: (error: Error) => void;
}

export interface DshSessionControllers {
  skills: SpotlightSkillScopeController;
  context: SpotlightFrontendContextController;
  tools: SpotlightFrontendToolsController;
  knowledge: SpotlightKnowledgeController;
  interaction: SpotlightInteractionController;
}

interface RunState {
  id: string;
  sessionId: string | null;
  subjectId?: string;
  request: RunRequest;
  knownTools: Map<string, FrontendToolDescriptorV1>;
  events: SpotlightServerRunEvent[];
  turnEvents: SpotlightTurnEvent[];
  projector: SpotlightLifecycleProjector;
  subscribers: Set<RunSubscriber>;
  turnSubscribers: Set<TurnSubscriber>;
  pending: Map<string, PendingHostAction>;
  pendingQuestions: Map<string, PendingUserQuestion>;
  controller: AbortController;
  cancelAgent: (() => void) | null;
  status: SpotlightRunStatus;
  observed: AgentUiContext | undefined;
  startedAt: number;
  seq: number;
  step: number;
  toolCalls: number;
  hostDispatches: number;
  hostRedispatches: number;
  invokedClientTools: string[];
  invokedKnowledgeTools: number;
  watchdog: NodeJS.Timeout | null;
  contextCharacters: number;
  outputCharacters: number;
  assistantResponseEmitted: boolean;
  actualInputTokens: number;
  actualOutputTokens: number;
  hasActualUsage: boolean;
}

export interface RunManagerOptions {
  project: ProjectPack;
  /** Shared DSH runtime instance; when omitted, auto-created from `modelConfig` or `llmAdapter`. */
  dshRuntime?: SpotlightDshRuntime<DshSessionControllers>;
  modelConfig?: SpotlightModelConfig;
  llmAdapter?: LlmAdapter;
  /** Validate/resolve a per-turn model override id. */
  resolveModelId?: (modelId: string) => string;
  preferenceStore?: SpotlightPreferenceStore;
  sessionsDir?: string;
  /** Budget for a host call while a browser is attached. */
  hostActionTimeoutMs?: number;
  /** Total wall-clock budget for a host call, including time spent disconnected. */
  hostActionMaxWaitMs?: number;
  runTtlMs?: number;
  durableState?: SpotlightDurableState;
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
  return `sha256:${createHash("sha256")
    .update(canonicalJson(input))
    .digest("hex")}`;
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

function validateStructuredOutput(
  rawText: string,
  outputSchema: Record<string, unknown> | undefined,
): string {
  if (!outputSchema) return rawText;
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu);
  const candidateText = (fenced ? fenced[1]! : trimmed).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidateText);
  } catch {
    throw new Error(
      "OUTPUT_SCHEMA_VALIDATION_FAILED: model reply is not valid JSON.",
    );
  }
  const validation = validateJsonSchemaValue(parsed, outputSchema);
  if (!validation.valid) {
    throw new Error(
      `OUTPUT_SCHEMA_VALIDATION_FAILED: ${validation.issues
        .map((issue) => `${issue.path} ${issue.message}`)
        .join("; ")}`,
    );
  }
  return JSON.stringify(parsed);
}

function extractFallbackSessionText(session: {
  seq: number;
  eventAt?: (seq: number) => unknown;
}): string {
  // In rare cases where a custom adapter finishes without streaming text-delta,
  // inspect trailing session events backwards for the latest assistant message.
  if (typeof session.eventAt !== "function") return "";
  for (let seq = Number(session.seq); seq >= 1; seq -= 1) {
    const event = session.eventAt(seq) as
      | {
          type?: string;
          data?: {
            message?: {
              content?: Array<{ type?: string; text?: string }>;
            };
          };
        }
      | undefined;
    if (!event) continue;
    if (event.type === "turn/start") break;
    if (event.type === "assistant/message") {
      const blocks = event.data?.message?.content ?? [];
      const text = blocks
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text!)
        .join("");
      if (text.trim()) return text;
    }
  }
  return "";
}

export class RunManager {
  private readonly runs = new Map<string, RunState>();
  private readonly runsBySession = new Map<string, Set<string>>();
  private readonly sessionQueues = new Map<string, Promise<void>>();
  /** Ids of runs that finished and aged out, so the API can answer 410 not 404. */
  private readonly expired = new Set<string>();
  private readonly policy = new SpotlightPolicyEngine();
  private runtimePromise: Promise<
    SpotlightDshRuntime<DshSessionControllers>
  > | null = null;
  private ownsRuntime = false;

  constructor(private readonly options: RunManagerOptions) {
    if (options.dshRuntime) {
      this.runtimePromise = Promise.resolve(options.dshRuntime);
    }
  }

  private getOrCreateRuntime(): Promise<
    SpotlightDshRuntime<DshSessionControllers>
  > {
    if (!this.runtimePromise) {
      this.ownsRuntime = true;
      this.runtimePromise = SpotlightDshRuntime.create<DshSessionControllers>({
        modelConfig: this.options.modelConfig,
        llmAdapter: this.options.llmAdapter,
        defaultModel: this.options.modelConfig?.model,
        sessionsDir: this.options.sessionsDir,
      });
    }
    return this.runtimePromise;
  }

  async dispose(): Promise<void> {
    if (this.ownsRuntime && this.runtimePromise) {
      const rt = await this.runtimePromise.catch(() => null);
      await rt?.dispose();
    }
  }

  listServerToolNames(): string[] {
    const names = ["skill", "ask_user_question"];
    if (this.options.project.knowledgeProvider) {
      names.push("project_knowledge_search");
    }
    if (this.options.project.webSearchProvider) {
      names.push("web_search");
    }
    if (this.options.preferenceStore) {
      names.push(
        "user_memory_recall",
        "user_memory_save",
        "user_memory_forget",
      );
    }
    for (const tool of this.options.project.serverTools) {
      names.push(tool.name);
    }
    return names;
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
        ? knowledgeProvider.checkReady(signal).catch((err) => ({
            ok: false,
            detail: err instanceof Error ? err.message : String(err),
          }))
        : Promise.resolve({
            ok: true,
            detail: knowledgeProvider ? "configured" : "unconfigured",
          }),
      webProvider?.checkReady
        ? webProvider.checkReady(signal).catch((err) => ({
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
      const runtime = await this.getOrCreateRuntime();
      await runtime.forkSession(sourceKey, targetKey);
    } catch {
      // Non-persisted ephemeral sessions degrade gracefully.
    }
  }

  createRun(request: RunRequest): { id: string } {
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

    const knownTools = new Map<string, FrontendToolDescriptorV1>();
    for (const tool of request.clientToolManifest?.tools ?? []) {
      knownTools.set(tool.name, tool);
    }
    for (const tool of request.activeTools ?? []) {
      knownTools.set(tool.name, tool);
    }

    const contextChars =
      (request.userQuestion?.length ?? 0) +
      (request.uiContext ? JSON.stringify(request.uiContext).length : 0);

    const run: RunState = {
      id,
      sessionId,
      subjectId: request.auth?.subjectId,
      request,
      knownTools,
      events: [],
      turnEvents: [startEvent],
      projector,
      subscribers: new Set(),
      turnSubscribers: new Set(),
      pending: new Map(),
      pendingQuestions: new Map(),
      controller: new AbortController(),
      cancelAgent: null,
      status: "running",
      observed: request.uiContext,
      startedAt,
      seq: 0,
      step: 0,
      toolCalls: 0,
      hostDispatches: 0,
      hostRedispatches: 0,
      invokedClientTools: [],
      invokedKnowledgeTools: 0,
      watchdog: null,
      contextCharacters: contextChars,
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
    queueMicrotask(() => void this.scheduleExecution(run));
    return { id };
  }

  private scheduleExecution(run: RunState): Promise<void> {
    const key = run.sessionId
      ? `${this.options.project.projectId}:${run.sessionId}`
      : `${this.options.project.projectId}:ephemeral:${run.id}`;
    const prev = this.sessionQueues.get(key) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => this.execute(run, key))
      .finally(() => {
        if (this.sessionQueues.get(key) === next) {
          this.sessionQueues.delete(key);
        }
      });
    this.sessionQueues.set(key, next);
    return next;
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
    for (const q of run.pendingQuestions.values()) {
      q.reject(new Error("Run finished before user answered question"));
    }
    run.pendingQuestions.clear();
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
      if (bucket && bucket.size === 0) {
        this.runsBySession.delete(run.sessionId);
      }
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
          const descriptor = run.knownTools.get(call.name);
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
            decision.action === "require_approval"
              ? decision.reason
              : undefined;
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
    if (
      this.hasActiveSubscribers(run) ||
      (run.pending.size === 0 && run.pendingQuestions.size === 0)
    ) {
      return;
    }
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
    | {
        ok: false;
        code:
          | "CLIENT_TOOL_CALL_NOT_FOUND"
          | "APPROVAL_INPUT_DIGEST_MISMATCH";
      } {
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

  answerUserQuestion(
    runId: string,
    request: SpotlightUserQuestionAnswerRequest,
  ): boolean {
    const run = this.runs.get(runId);
    if (!run) return false;
    const pending =
      run.pendingQuestions.get(request.requestId) ??
      (run.pendingQuestions.size === 1
        ? [...run.pendingQuestions.values()][0]
        : undefined);
    if (!pending) return false;
    run.pendingQuestions.delete(pending.requestId);
    const answers = Array.isArray(request.answers) ? request.answers : [];
    this.emit(run, {
      type: "user_question_answered",
      at: Date.now(),
      requestId: pending.requestId,
      answers,
    });
    if (run.status === "waiting_for_host") this.setStatus(run, "running");
    pending.resolve(answers);
    return true;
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
    pending.connectedMs = 0;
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

    if (Array.isArray(result.activeTools)) {
      assertRegisterableClientTools(result.activeTools);
      for (const tool of result.activeTools) {
        run.knownTools.set(tool.name, tool);
      }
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
              routePath: (result.uiContext as Record<string, unknown>)
                .routePath,
              sceneLevel: (result.uiContext as Record<string, unknown>)
                .sceneLevel,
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
    try {
      run.cancelAgent?.();
    } catch {
      // Agent may already be idle or tearing down.
    }
    this.stopWatchdog(run);
    for (const pending of run.pending.values()) {
      pending.reject(new Error("Run cancelled"));
    }
    run.pending.clear();
    for (const q of run.pendingQuestions.values()) {
      q.reject(new Error("Run cancelled"));
    }
    run.pendingQuestions.clear();
    run.status = "cancelled";
    this.options.durableState?.finishTurn(run.id, "interrupted");
    return true;
  }

  private runSummary(run: RunState): SpotlightRunSummary {
    const estimatedInput = estimateTokensCjkAware(
      "x".repeat(run.contextCharacters),
    );
    const estimatedOutput = estimateTokensCjkAware(
      "x".repeat(run.outputCharacters),
    );
    const inputTokens = run.hasActualUsage
      ? run.actualInputTokens
      : estimatedInput;
    const outputTokens = run.hasActualUsage
      ? run.actualOutputTokens
      : estimatedOutput;
    return {
      steps: Math.max(1, run.step),
      toolCalls: run.toolCalls,
      hostDispatches: run.hostDispatches,
      hostRedispatches: run.hostRedispatches,
      elapsedMs: Date.now() - run.startedAt,
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      contextCharacters: run.contextCharacters,
      contextCompacted: false,
    };
  }

  private async execute(run: RunState, sessionKey: string): Promise<void> {
    if (isTerminalStatus(run.status) || run.controller.signal.aborted) {
      return;
    }
    const startedAt = run.startedAt;
    const turnId = run.id;
    const project = this.options.project;

    this.emit(run, {
      type: "turn_transition",
      at: Date.now(),
      turnId,
      phase: "analyzing",
      summary: "正在分析您的请求并调度工具。",
    });

    let detachKnowledge: (() => void) | null = null;
    let detachTools: (() => void) | null = null;
    let detachInteraction: (() => void) | null = null;
    const isEphemeral = !run.sessionId;

    try {
      const requestedModel = run.request.model?.trim();
      const targetModel = requestedModel
        ? this.options.resolveModelId
          ? this.options.resolveModelId(requestedModel)
          : requestedModel
        : undefined;

      const runtime = await this.getOrCreateRuntime();
      const entry = await runtime.acquireSession(sessionKey, () => {
        const meta = {} as DshSessionControllers;
        return {
          meta,
          model: targetModel,
          setup: (agentCtx, agent) => {
            meta.skills = new SpotlightSkillScopeController(agentCtx);
            meta.context = new SpotlightFrontendContextController(agentCtx, {
              projectId: project.projectId,
              projectSystemPrompt: project.systemPrompt,
            });
            meta.tools = new SpotlightFrontendToolsController(agentCtx, agent);
            meta.knowledge = new SpotlightKnowledgeController(
              agentCtx,
              agent,
              project,
              this.options.preferenceStore,
            );
            meta.interaction = new SpotlightInteractionController(
              runtime.ctx,
              agentCtx,
              agent,
              meta.skills,
            );
          },
        };
      });

      if (run.controller.signal.aborted || isTerminalStatus(run.status)) {
        return;
      }

      run.cancelAgent = () => {
        entry.handle.agent.cancel({ kind: "user" });
      };

      if (targetModel) {
        entry.handle.agent.model.select({
          provider: SPOTLIGHT_DSH_PROVIDER,
          model: targetModel,
        });
      }

      const initialActiveTools =
        run.request.activeTools ??
        run.request.clientToolManifest?.tools ??
        [];
      assertRegisterableClientTools(initialActiveTools);
      for (const tool of initialActiveTools) {
        run.knownTools.set(tool.name, tool);
      }

      const allKnownTools = [...run.knownTools.values()];
      const preparedSkills = prepareRunSkills(
        run.request.skills,
        allKnownTools,
        this.listServerToolNames(),
      );
      entry.meta.skills.syncSkills(preparedSkills);
      entry.meta.tools.syncTools(initialActiveTools);

      const memoryEnabled = isMemoryReadEnabled(run.request);
      const memorySubjectId =
        run.subjectId ??
        (
          run.request as RunRequest & {
            memorySubjectId?: string;
          }
        ).memorySubjectId;
      const userPreferencesSummary =
        memoryEnabled && memorySubjectId && this.options.preferenceStore
          ? this.options.preferenceStore.summarizeForPrompt(
              project.projectId,
              memorySubjectId,
            )
          : undefined;

      entry.meta.context.updateProjectPrompt(project.systemPrompt);
      entry.meta.context.updateSnapshot({
        projectId: project.projectId,
        interactionMode:
          run.request.interactionMode === "voice" ? "voice" : "text",
        uiContext: run.observed,
        additionalContext: run.request.additionalContext,
        outputSchema: run.request.outputSchema,
        memoryEnabled,
        userPreferencesSummary,
      });

      const bridge = this.hostBridge(run);
      const runContext: RunContext = {
        request: run.request,
        runId: run.id,
        project,
        host: bridge,
        signal: run.controller.signal,
        auth: run.request.auth,
        observed: () => run.observed,
      };

      let streamedText = "";
      let stepHadToolSinceLastText = false;
      let askedUserQuestion = false;

      detachKnowledge = entry.meta.knowledge.attachTurnObserver({
        getRunContext: () => runContext,
        getMemorySubjectId: () => memorySubjectId,
        isMemoryEnabled: () => memoryEnabled,
        onKnowledgeEvent: (_source, _providerId, query, ev) => {
          const callInfo: SpotlightToolCallInfo = {
            id: ev.callId,
            name: ev.toolName,
            input: { query },
            displayName: ev.displayName,
            target: "server",
          };
          if (ev.kind === "start") {
            run.step += 1;
            run.toolCalls += 1;
            run.invokedKnowledgeTools += 1;
            stepHadToolSinceLastText = true;
            this.emit(run, {
              type: "tool_start",
              at: Date.now(),
              iteration: run.step,
              call: callInfo,
            });
            return;
          }
          if (ev.kind === "progress") {
            this.emit(run, {
              type: "tool_progress",
              at: Date.now(),
              iteration: run.step,
              call: callInfo,
              summary: ev.summary,
            });
            return;
          }
          this.emit(run, {
            type: "tool_result",
            at: Date.now(),
            iteration: run.step,
            result: {
              call: callInfo,
              success: ev.success,
              summary: ev.success
                ? `检索到 ${ev.items?.length ?? 0} 条相关资料`
                : ev.error || "检索失败",
              output: ev.items,
              error: ev.error,
              trace: [],
            },
          });
        },
      });

      detachTools = entry.meta.tools.attachTurnBridge({
        onToolInvoked: (descriptor) => {
          const linkedSkill = entry.meta.skills.resolveForTool(descriptor.name);
          if (linkedSkill) {
            this.emit(run, {
              type: "skill_used",
              at: Date.now(),
              skill: linkedSkill.originalName,
              displayName: linkedSkill.displayName,
              source: "router",
            });
          }
        },
        onUiContextUpdated: (uiContext) => {
          run.observed = uiContext;
          entry.meta.context.updateSnapshot({ uiContext });
        },
        dispatchBrowserTool: async ({ callId, descriptor, input, signal }) => {
          run.step += 1;
          run.toolCalls += 1;
          run.invokedClientTools.push(descriptor.name);
          stepHadToolSinceLastText = true;

          const displayName =
            descriptor.description?.split(/[（(。；\n]/u)[0]?.trim() ||
            descriptor.name;
          const call: HostActionCall = {
            id: callId,
            name: descriptor.name,
            input,
            displayName,
          };

          this.emit(run, {
            type: "tool_start",
            at: Date.now(),
            iteration: run.step,
            call: { ...call, target: "browser" },
          });

          const onAbort = () => {
            for (const [corrId, p] of run.pending.entries()) {
              if (p.call.id === callId) {
                run.pending.delete(corrId);
                p.reject(new Error("Tool call aborted"));
              }
            }
          };
          signal.addEventListener("abort", onAbort, { once: true });

          try {
            const response = await bridge.request(call);
            if (Array.isArray(response.activeTools)) {
              for (const t of response.activeTools) {
                run.knownTools.set(t.name, t);
              }
            }
            this.emit(run, {
              type: "tool_result",
              at: Date.now(),
              iteration: run.step,
              result: {
                call: { ...call, target: "browser" },
                success: response.success,
                summary: response.success
                  ? `${displayName}已完成`
                  : response.error || `${displayName}执行失败`,
                output: response.output,
                error: response.error,
                trace: response.trace ?? [],
              },
            });
            return response;
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            this.emit(run, {
              type: "tool_result",
              at: Date.now(),
              iteration: run.step,
              result: {
                call: { ...call, target: "browser" },
                success: false,
                summary: message,
                error: message,
                trace: [],
              },
            });
            throw error;
          } finally {
            signal.removeEventListener("abort", onAbort);
          }
        },
      });

      detachInteraction = entry.meta.interaction.attachTurnSink({
        interactionMode:
          run.request.interactionMode === "voice" ? "voice" : "text",
        onReasoningDelta: () => {},
        onAssistantDelta: (delta) => {
          if (!delta) return;
          let chunk = delta;
          if (
            stepHadToolSinceLastText &&
            streamedText.length > 0 &&
            !streamedText.endsWith("\n") &&
            !chunk.startsWith("\n")
          ) {
            chunk = `\n${chunk}`;
          }
          stepHadToolSinceLastText = false;
          streamedText += chunk;
          if (run.request.outputSchema) return;
          this.emit(run, {
            type: "assistant_delta",
            at: Date.now(),
            iteration: run.step,
            delta: chunk,
          });
        },
        onVoiceSentence: (sentence) => {
          if (run.request.outputSchema) return;
          this.emit(run, {
            type: "voice_sentence",
            at: Date.now(),
            index: sentence.index,
            text: sentence.text,
          });
        },
        onUsage: (usage) => {
          run.hasActualUsage = true;
          run.actualInputTokens += usage.inputTokens ?? 0;
          run.actualOutputTokens += usage.outputTokens ?? 0;
        },
        onSkillUsed: (skill) => {
          this.emit(run, {
            type: "skill_used",
            at: Date.now(),
            skill: skill.name,
            displayName: skill.displayName,
            source: skill.source,
          });
        },
        onUserQuestionRequested: ({ requestId, questions, signal }) =>
          new Promise<SpotlightUserQuestionAnswerEntry[]>((resolve, reject) => {
            askedUserQuestion = true;
            stepHadToolSinceLastText = true;
            run.pendingQuestions.set(requestId, {
              requestId,
              questions,
              resolve,
              reject,
            });
            this.setStatus(
              run,
              "waiting_for_host",
              "等待用户选择或补充参数。",
            );
            this.emit(run, {
              type: "user_question_request",
              at: Date.now(),
              requestId,
              questions,
            });
            const onAbort = () => {
              if (run.pendingQuestions.delete(requestId)) {
                reject(new Error("User question cancelled"));
              }
            };
            signal?.addEventListener("abort", onAbort, { once: true });
          }),
      });

      entry.handle.agent.followup(
        createUserMessage({
          content: [{ type: "text", text: run.request.userQuestion }],
          source: { kind: "user" },
        }),
      );

      await entry.handle.agent.whenIdle();
      await runtime.flushSession(sessionKey);

      if (isTerminalStatus(run.status) || run.controller.signal.aborted) {
        return;
      }

      const rawReply =
        streamedText.trim() ||
        extractFallbackSessionText(
          entry.handle.agent.session as unknown as {
            seq: number;
            eventAt?: (seq: number) => unknown;
          },
        );
      const assistantReply = validateStructuredOutput(
        rawReply,
        run.request.outputSchema,
      );

      run.outputCharacters = assistantReply.length;
      if (!run.assistantResponseEmitted) {
        run.assistantResponseEmitted = true;
        this.emit(run, {
          type: "assistant_response",
          at: Date.now(),
          iteration: run.step,
          content: assistantReply,
        });
      }

      const stopReason =
        run.invokedClientTools.length > 0
          ? "action"
          : askedUserQuestion && run.invokedKnowledgeTools === 0
            ? "clarify"
            : "knowledge";

      this.finish(run, {
        type: "run_completed",
        at: Date.now(),
        runId: run.id,
        turnId,
        assistantReply,
        commandName: run.invokedClientTools.at(-1) ?? null,
        stopReason,
        failureClass: null,
        elapsedMs: Date.now() - startedAt,
        summary: this.runSummary(run),
      });
    } catch (error) {
      if (isTerminalStatus(run.status) || run.controller.signal.aborted) {
        return;
      }
      this.finish(run, {
        type: "run_error",
        at: Date.now(),
        runId: run.id,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      detachKnowledge?.();
      detachTools?.();
      detachInteraction?.();
      run.cancelAgent = null;
      if (isEphemeral && this.runtimePromise) {
        const rt = await this.runtimePromise.catch(() => null);
        await rt?.releaseSession(sessionKey).catch(() => {});
      }
    }
  }
}

function isTerminalStatus(status: SpotlightRunStatus): boolean {
  return (
    status === "completed" || status === "failed" || status === "cancelled"
  );
}
