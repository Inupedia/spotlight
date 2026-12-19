import { createUserMessage, type LlmAdapter } from "@deepseek-ai/dsh-llm";
import {
  validateJsonSchemaValue,
  type AgentUiContext,
  type CreateRunRequest,
  type FrontendToolDescriptorV1,
  type HostToolResultRequest,
  type SpotlightActionCardAction,
  type SpotlightActiveRun,
  type SpotlightActiveToolsResyncRequest,
  type SpotlightProjectPolicyV1,
  type SpotlightRunStatus,
  type SpotlightRunSummary,
  type SpotlightToolApprovalRequest,
  type SpotlightTurnEvent,
  type SpotlightUserQuestionAnswerEntry,
  type SpotlightUserQuestionAnswerRequest,
  type SpotlightUserQuestionPrompt,
  type ToolTraceEvent,
} from "@inupedia/spotlight-protocol";
import {
  TurnActiveToolTracker,
  type ActiveToolMutationResult,
} from "./activeToolState.js";
import type {
  HostActionCall,
  ProjectPack,
  RunAuthContext,
  RunContext,
  SpotlightToolCallInfo,
} from "./contracts.js";
import type { SpotlightDurableState } from "./durableState.js";
import {
  HostActionCoordinator,
  computeInputDigest,
  type CompleteHostActionResult,
  type DecideHostApprovalResult,
} from "./hostActionCoordinator.js";
import { SpotlightLifecycleProjector } from "./lifecycleAdapter.js";
import { SpotlightPolicyEngine } from "./policy.js";
import {
  assertRegisterableClientTools,
  isMemoryReadEnabled,
} from "./safety.js";
import { prepareRunSkills } from "./skills.js";
import { resolveTrustedActiveTools } from "./trustedTools.js";
import { UserQuestionCoordinator } from "./userQuestionCoordinator.js";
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

export { computeInputDigest };
export type { CompleteHostActionResult, DecideHostApprovalResult };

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
  trustedTools: ReadonlyMap<string, FrontendToolDescriptorV1>;
  knownTools: Map<string, FrontendToolDescriptorV1>;
  activeToolTracker: TurnActiveToolTracker;
  events: SpotlightServerRunEvent[];
  turnEvents: SpotlightTurnEvent[];
  projector: SpotlightLifecycleProjector;
  subscribers: Set<RunSubscriber>;
  turnSubscribers: Set<TurnSubscriber>;
  hostCoordinator: HostActionCoordinator;
  questionCoordinator: UserQuestionCoordinator;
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
  /** Idle TTL (ms) before an inactive DSH session handle is flushed and evicted from RAM. */
  sessionIdleTtlMs?: number;
  /** Maximum concurrent live DSH session handles kept in RAM. */
  maxLiveSessions?: number;
  /** Budget for a host call while a browser is attached. */
  hostActionTimeoutMs?: number;
  /** Total wall-clock budget for a host call, including time spent disconnected or awaiting approval. */
  hostActionMaxWaitMs?: number;
  runTtlMs?: number;
  durableState?: SpotlightDurableState;
  /**
   * Require explicit POST /v1/turns/:turnId/approvals before accepting risky tool results.
   * Defaults to `true` (fail-closed).
   */
  enforceServerApprovals?: boolean;
  /**
   * Optional server-owned trusted ClientToolManifestV1 (overrides `project.trustedToolManifest`).
   * When present, client-submitted manifests cannot introduce unpinned tools or alter safety metadata,
   * and `enforceTrustedManifest` defaults to `true`.
   */
  trustedToolManifest?: RunContext["request"]["clientToolManifest"];
  /** Optional dynamic project policy getter for emergency disable & role-based overrides (T17/T18). */
  getProjectPolicy?: () => SpotlightProjectPolicyV1 | undefined;
  /**
   * When true, reject any runtime `activeTools` entry not declared in the trusted manifest
   * (including rejecting all dynamic tools when the trusted manifest is empty).
   * Defaults to `true` when a server-pinned `trustedToolManifest` is configured, else `false`.
   */
  enforceTrustedManifest?: boolean;
}

const MAX_REMEMBERED_EXPIRED_RUNS = 1_000;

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
        sessionIdleTtlMs: this.options.sessionIdleTtlMs,
        maxLiveSessions: this.options.maxLiveSessions,
      });
    }
    return this.runtimePromise;
  }

  async dispose(): Promise<void> {
    for (const run of this.runs.values()) {
      run.hostCoordinator.stopWatchdog();
    }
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

  getTrustedToolManifest(): RunContext["request"]["clientToolManifest"] | undefined {
    return (
      this.options.trustedToolManifest ??
      this.options.project.trustedToolManifest
    );
  }

  isTrustedManifestEnforced(): boolean {
    return (
      this.options.enforceTrustedManifest ??
      Boolean(this.getTrustedToolManifest())
    );
  }

  isServerApprovalsEnforced(): boolean {
    return this.options.enforceServerApprovals !== false;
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

    return {
      ok: durableOk && knowledgeCheck.ok && webCheck.ok,
      checks: {
        durableState: { ok: durableOk },
        knowledge: {
          ok: knowledgeCheck.ok,
          provider: knowledgeProvider?.id ?? null,
          detail: knowledgeCheck.detail,
        },
        webSearch: {
          ok: webCheck.ok,
          provider: webProvider?.id ?? null,
          detail: webCheck.detail,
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

    const serverPinnedManifest = this.getTrustedToolManifest();
    const enforceTrustedManifest = this.isTrustedManifestEnforced();
    const authoritativeTools = serverPinnedManifest
      ? serverPinnedManifest.tools
      : (request.clientToolManifest?.tools ?? []);
    if (authoritativeTools.length > 0) {
      assertRegisterableClientTools(authoritativeTools);
    }
    const trustedTools = new Map<string, FrontendToolDescriptorV1>();
    for (const tool of authoritativeTools) {
      trustedTools.set(tool.name, tool);
    }

    if (serverPinnedManifest && request.clientToolManifest?.tools?.length) {
      resolveTrustedActiveTools({
        trustedTools,
        activeTools: request.clientToolManifest.tools,
        enforceTrustedManifest,
      });
    }

    const knownTools = new Map<string, FrontendToolDescriptorV1>();
    let sanitizedInitialActive: FrontendToolDescriptorV1[] | undefined;
    if (Array.isArray(request.activeTools)) {
      sanitizedInitialActive = resolveTrustedActiveTools({
        trustedTools,
        activeTools: request.activeTools,
        enforceTrustedManifest,
      });
    }

    const activeToolTracker = new TurnActiveToolTracker({
      scopeId: request.scopeId,
      initialRevision: request.activeToolRevision ?? 0,
      trustedCatalog: trustedTools,
      initialActiveNames: request.activeToolNames,
      initialActiveDescriptors: sanitizedInitialActive,
      initialUpdates: request.activeToolUpdates,
      enforceTrustedManifest,
    });

    const initialActiveDescriptors = activeToolTracker.listActiveDescriptors();
    for (const tool of initialActiveDescriptors) {
      knownTools.set(tool.name, tool);
    }

    const sanitizedRequest: RunRequest = {
      ...request,
      ...(serverPinnedManifest
        ? { clientToolManifest: serverPinnedManifest }
        : {}),
      ...(request.activeToolNames !== undefined || sanitizedInitialActive !== undefined
        ? { activeTools: initialActiveDescriptors }
        : {}),
    };

    const contextChars =
      (sanitizedRequest.userQuestion?.length ?? 0) +
      (sanitizedRequest.uiContext
        ? JSON.stringify(sanitizedRequest.uiContext).length
        : 0);

    // Forward reference used by coordinator callbacks.
    // eslint-disable-next-line prefer-const
    let run!: RunState;

    const hostCoordinator = new HostActionCoordinator({
      runId: id,
      policy: this.policy,
      turnPolicy: sanitizedRequest.policy,
      trustedTools,
      knownTools,
      activeToolTracker,
      getProjectPolicy: this.options.getProjectPolicy,
      callerRoles: sanitizedRequest.auth?.roles,
      durableState: this.options.durableState,
      enforceServerApprovals: this.isServerApprovalsEnforced(),
      enforceTrustedManifest,
      hostActionTimeoutMs: this.options.hostActionTimeoutMs ?? 30_000,
      hostActionMaxWaitMs: this.options.hostActionMaxWaitMs ?? 180_000,
      hasActiveSubscribers: () => this.hasActiveSubscribers(run),
      onDispatch: ({
        correlationId,
        call,
        dispatch,
        isRedispatch,
        inputDigest,
        approvalRequired,
        approvalReason,
        approvalPending,
      }) => {
        run.hostDispatches += 1;
        if (isRedispatch) run.hostRedispatches += 1;
        this.emit(run, {
          type: "host_action_request",
          at: Date.now(),
          iteration: run.step,
          request: {
            correlationId,
            call,
            dispatch,
            inputDigest,
            approvalRequired,
            approvalReason,
            approvalPending,
          },
        });
      },
      onProgress: (call, summary) => {
        this.emit(run, {
          type: "tool_progress",
          at: Date.now(),
          iteration: run.step,
          call: { ...call, target: "browser" },
          summary,
        });
      },
      onObservedUiContext: (uiContext) => {
        run.observed = uiContext;
      },
      onResumeRunning: (detail) => {
        if (run.status === "waiting_for_host") {
          this.setStatus(run, "running", detail);
        }
      },
    });

    const questionCoordinator = new UserQuestionCoordinator();

    run = {
      id,
      sessionId,
      subjectId: sanitizedRequest.auth?.subjectId,
      request: sanitizedRequest,
      trustedTools,
      knownTools,
      activeToolTracker,
      events: [],
      turnEvents: [startEvent],
      projector,
      subscribers: new Set(),
      turnSubscribers: new Set(),
      hostCoordinator,
      questionCoordinator,
      controller: new AbortController(),
      cancelAgent: null,
      status: "running",
      observed: sanitizedRequest.uiContext,
      startedAt,
      seq: 0,
      step: 0,
      toolCalls: 0,
      hostDispatches: 0,
      hostRedispatches: 0,
      invokedClientTools: [],
      invokedKnowledgeTools: 0,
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
      const { auth: _auth, ...storableRequest } = sanitizedRequest;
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
    run.hostCoordinator.redispatchOnReconnect(run.status === "waiting_for_host");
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
    run.hostCoordinator.redispatchOnReconnect(run.status === "waiting_for_host");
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
      run.hostCoordinator.pending.has(event.request.correlationId)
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
      run.hostCoordinator.pending.has(event.item.clientRequest!.correlationId)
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
    run.hostCoordinator.cancelAll("Run finished before the host replied");
    run.questionCoordinator.cancelAll(
      "Run finished before user answered question",
    );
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

  private hasActiveSubscribers(run: RunState): boolean {
    return run.subscribers.size > 0 || run.turnSubscribers.size > 0;
  }

  private noteConnectionLoss(run: RunState): void {
    if (
      isTerminalStatus(run.status) ||
      this.hasActiveSubscribers(run) ||
      (run.hostCoordinator.pending.size === 0 &&
        run.questionCoordinator.pending.size === 0)
    ) {
      return;
    }
    this.setStatus(
      run,
      "waiting_for_host",
      "浏览器连接已断开，正在等待重新连接后继续。",
    );
  }

  decideHostApproval(
    runId: string,
    request: SpotlightToolApprovalRequest,
    decidedBy?: string,
  ): DecideHostApprovalResult {
    const run = this.runs.get(runId);
    if (!run) {
      return { ok: false, code: "CLIENT_TOOL_CALL_NOT_FOUND" };
    }
    return run.hostCoordinator.decideApproval(request, decidedBy);
  }

  answerUserQuestion(
    runId: string,
    request: SpotlightUserQuestionAnswerRequest,
  ): boolean {
    const run = this.runs.get(runId);
    if (!run) return false;
    return run.questionCoordinator.answer(request, (requestId, answers) => {
      this.emit(run, {
        type: "user_question_answered",
        at: Date.now(),
        requestId,
        answers,
      });
      if (run.status === "waiting_for_host") this.setStatus(run, "running");
    });
  }

  reportHostProgress(
    runId: string,
    correlationId: string,
    summary: string,
  ): boolean {
    const run = this.runs.get(runId);
    if (!run) return false;
    return run.hostCoordinator.reportProgress(correlationId, summary);
  }

  completeHostActionDetailed(
    runId: string,
    result: HostToolResultRequest,
  ): CompleteHostActionResult {
    const run = this.runs.get(runId);
    if (!run) {
      return { ok: false, code: "CLIENT_TOOL_CALL_NOT_FOUND" };
    }
    return run.hostCoordinator.complete(result);
  }

  resyncActiveTools(
    runId: string,
    req: SpotlightActiveToolsResyncRequest,
  ): ActiveToolMutationResult | null {
    const run = this.runs.get(runId);
    if (!run) return null;
    const outcome = run.activeToolTracker.replaceSnapshot({
      scopeId: req.scopeId,
      baseRevision: req.baseRevision,
      revision: req.revision,
      activeToolNames: req.activeToolNames,
      updates: req.updates,
      enforceTrustedManifest: this.isTrustedManifestEnforced(),
    });
    if (outcome.ok) {
      run.knownTools.clear();
      for (const tool of outcome.activeDescriptors) {
        run.knownTools.set(tool.name, tool);
      }
    }
    return outcome;
  }

  completeHostAction(runId: string, result: HostToolResultRequest): boolean {
    return this.completeHostActionDetailed(runId, result).ok;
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
    run.hostCoordinator.cancelAll("Run cancelled");
    run.questionCoordinator.cancelAll("Run cancelled");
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
    let turnMarkedActive = false;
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

      runtime.beginTurn(sessionKey);
      turnMarkedActive = true;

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
        if (!run.trustedTools.has(tool.name)) {
          run.knownTools.set(tool.name, tool);
        }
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

      const bridge = run.hostCoordinator.createBridge();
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
            run.hostCoordinator.abortCallById(callId);
          };
          signal.addEventListener("abort", onAbort, { once: true });

          try {
            const response = await bridge.request(call);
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
          run.questionCoordinator.request({
            requestId,
            questions,
            signal,
            onWaiting: () => {
              askedUserQuestion = true;
              stepHadToolSinceLastText = true;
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
            },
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
      if (this.runtimePromise) {
        const rt = await this.runtimePromise.catch(() => null);
        if (turnMarkedActive) {
          rt?.endTurn(sessionKey);
        }
        if (isEphemeral) {
          await rt?.releaseSession(sessionKey).catch(() => {});
        }
      }
    }
  }
}

function isTerminalStatus(status: SpotlightRunStatus): boolean {
  return (
    status === "completed" || status === "failed" || status === "cancelled"
  );
}
