import {
  SPOTLIGHT_APP_PROTOCOL_V1,
  defaultSpotlightClientCapabilities,
  spotlightSkillToolNames,
  type AgentUiContext,
  type FrontendToolManifestV1,
  type HostToolProgressRequest,
  type HostToolResultRequest,
  type HostToolResultResponse,
  type SpotlightActiveToolsResyncRequest,
  type SpotlightActiveToolsResyncResponse,
  type SpotlightInitializeResponse,
  type SpotlightItem,
  type SpotlightSkill,
  type SpotlightSkillRegistration,
  type SpotlightThread,
  type SpotlightToolApprovalRequest,
  type SpotlightToolApprovalResponse,
  type SpotlightTurn,
  type SpotlightTurnEvent,
  type SpotlightTurnStartRequest,
  type SpotlightUserQuestionAnswerEntry,
  type SpotlightUserQuestionAnswerRequest,
  type SpotlightUserQuestionItem,
} from "@inupedia/spotlight-protocol";
import {
  createSpotlightHttp,
  type SpotlightClientConfig,
  SpotlightHttpError,
} from "./http.js";
import {
  createClientToolManifest,
  createClientToolRegistry,
  type ClientTool,
} from "./clientTool.js";
import type { SpotlightResourceProvider } from "./resourceProvider.js";
import {
  computeActiveToolDelta,
  executeScopedSpotlightTool,
  type SpotlightScope,
} from "./runtime/index.js";
import { executeSpotlightTurnStream } from "./turnDriver.js";

export interface SpotlightAppClientOptions extends SpotlightClientConfig {
  toolManifest?:
    | FrontendToolManifestV1
    | (() => FrontendToolManifestV1 | Promise<FrontendToolManifestV1>);
  /** Preferred: register Tools and let the SDK derive and snapshot the manifest. */
  tools?: readonly ClientTool[] | (() => readonly ClientTool[]);
  /** Resource providers generate search/get/action Tools and optional Skills. */
  resources?:
    | readonly SpotlightResourceProvider[]
    | (() => readonly SpotlightResourceProvider[]);
  frontendBuildId?: string;
  /** Optional explicit deployment environment ID verified against the server. */
  environmentId?: string;
  /** Optional client application instance ID isolating multiple instances on one page. */
  instanceId?: string;
  /** Optional tenant ID included in initialization cache keys. */
  tenantId?: string;
  /** Optional authenticated subject ID included in initialization cache keys. */
  subjectId?: string | (() => string | undefined);
  /** Optional precompiled skill content digest for cache invalidation. */
  skillVersion?: string;
  /** Optional shared SpotlightScope bound to this client instance (T04/T05). */
  scope?: SpotlightScope;
  /** Optional base UI context provider merged with `scope` slices on each turn & tool refresh. */
  getUiContext?: () => AgentUiContext | undefined;
  /** Negotiate 1.2 `activeToolRefs` delta protocol when supported by the server (default true when `scope` is bound). */
  activeToolRefs?: boolean;
  /** Optional legacy global ready wait mode for backward compatibility. */
  legacyGlobalReadyWait?: boolean;
  skills?:
    | Array<SpotlightSkill | SpotlightSkillRegistration>
    | (() => Array<SpotlightSkill | SpotlightSkillRegistration>);
  executeTool?: (request: {
    turnId: string;
    item: Extract<SpotlightItem, { type: "tool_call" }>;
    reportProgress?: (summary: string) => void;
    signal?: AbortSignal;
  }) => Promise<{
    success: boolean;
    output?: unknown;
    error?: string;
    trace?: HostToolResultRequest["trace"];
    uiContext?: HostToolResultRequest["uiContext"];
    activeTools?: HostToolResultRequest["activeTools"];
  }>;
  approveTool?: (request: {
    turnId: string;
    item: Extract<SpotlightItem, { type: "tool_call" }>;
    reason?: string;
  }) => boolean | Promise<boolean>;
  answerQuestion?: (request: {
    turnId: string;
    item: SpotlightUserQuestionItem;
  }) => Promise<SpotlightUserQuestionAnswerEntry[]>;
  clientInfo?: {
    name?: string;
    title?: string;
    version?: string;
  };
}

function valueOf<T>(value: T | (() => T)): T {
  return typeof value === "function" ? (value as () => T)() : value;
}

function normalizeSkills(
  skills: Array<SpotlightSkill | SpotlightSkillRegistration>,
): {
  registrations: SpotlightSkillRegistration[];
  definitions: SpotlightSkill[];
} {
  const definitions = skills.map((skill) => {
    const candidate = skill as SpotlightSkill & SpotlightSkillRegistration;
    return {
      ...candidate,
      policy: candidate.policy ?? {
        allowImplicitInvocation: candidate.allowImplicitInvocation !== false,
      },
    } satisfies SpotlightSkill;
  });
  return {
    definitions,
    registrations: definitions.map((skill) => ({
      name: skill.name,
      displayName: skill.interface?.displayName ?? skill.displayName,
      description: skill.description,
      version: skill.version,
      allowImplicitInvocation:
        skill.policy?.allowImplicitInvocation ??
        skill.disableModelInvocation !== true,
      userInvocable: skill.userInvocable,
      dependencies: { tools: spotlightSkillToolNames(skill) },
    })),
  };
}

export interface SpotlightRunResult {
  thread: SpotlightThread;
  turn: SpotlightTurn;
  events: SpotlightTurnEvent[];
  items: SpotlightItem[];
  finalResponse: string;
  summary?: Extract<SpotlightTurnEvent, { type: "turn.completed" }>["summary"];
}

export interface SpotlightRunOptions extends Omit<
  SpotlightTurnStartRequest,
  "input"
> {
  signal?: AbortSignal;
  threadId?: string;
  /** Optional observer invoked for every canonical Turn event in order. */
  onEvent?: (event: SpotlightTurnEvent) => void;
  /** Optional streaming token callback invoked on `item.delta` events. */
  onDelta?: (delta: string, itemId: string) => void;
}

export interface SpotlightThreadHandle {
  readonly id: string | undefined;
  run(
    input: string,
    options?: Omit<SpotlightRunOptions, "threadId">,
  ): Promise<SpotlightRunResult>;
}

async function asyncValueOf<T>(value: T | (() => T | Promise<T>)): Promise<T> {
  return typeof value === "function"
    ? await (value as () => T | Promise<T>)()
    : value;
}

function reconnectDelay(attempt: number): number {
  return Math.min(400 * 2 ** attempt, 5_000);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseSseFrames(buffer: string): {
  events: SpotlightTurnEvent[];
  rest: string;
} {
  const frames = buffer.split(/\n\n/u);
  const rest = frames.pop() ?? "";
  const events = frames.flatMap((frame) => {
    const data = frame
      .split(/\n/u)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data) return [];
    try {
      const parsed = JSON.parse(data) as SpotlightTurnEvent | { type: "ping" };
      return parsed.type === "ping" && !("seq" in parsed)
        ? []
        : [parsed as SpotlightTurnEvent];
    } catch {
      return [];
    }
  });
  return { events, rest };
}

export class SpotlightAppClient {
  private readonly http;
  private initialization: Promise<SpotlightInitializeResponse> | null = null;
  private initializedCacheKey: string | null = null;
  private capabilitySessionId: string | null = null;
  private negotiatedActiveToolRefs = false;
  private serverConfigRevision: string | null = null;
  private toolRegistry: ReturnType<typeof createClientToolRegistry> | null =
    null;

  constructor(private readonly options: SpotlightAppClientOptions) {
    this.http = createSpotlightHttp(options);
  }

  get supportsActiveToolRefs(): boolean {
    return this.negotiatedActiveToolRefs;
  }

  get configRevision(): string | null {
    return this.serverConfigRevision;
  }

  private async manifest(): Promise<FrontendToolManifestV1> {
    if (this.options.toolManifest)
      return asyncValueOf(this.options.toolManifest);
    const tools = this.resolveTools();
    if (this.options.scope) {
      const manifest = await this.options.scope.getOrCreateManifest({
        projectId: this.options.projectId,
        frontendBuildId: this.options.frontendBuildId?.trim() || "development",
        configuredTools: tools,
      });
      this.toolRegistry = createClientToolRegistry(
        this.options.scope.collectAllActiveTools(tools),
      );
      return manifest;
    }
    this.toolRegistry = createClientToolRegistry(tools);
    return createClientToolManifest({
      projectId: this.options.projectId,
      frontendBuildId: this.options.frontendBuildId?.trim() || "development",
      tools,
    });
  }

  private resolveResources(): readonly SpotlightResourceProvider[] {
    return this.options.resources ? valueOf(this.options.resources) : [];
  }

  private resolveTools(): readonly ClientTool[] {
    const direct = this.options.tools ? valueOf(this.options.tools) : [];
    return [
      ...direct,
      ...this.resolveResources().flatMap((resource) => resource.tools),
    ];
  }

  private resolveSkills(): Array<SpotlightSkill | SpotlightSkillRegistration> {
    const direct = this.options.skills ? valueOf(this.options.skills) : [];
    const generated = this.resolveResources().flatMap((resource) =>
      resource.skill ? [resource.skill] : [],
    );
    return [...direct, ...generated];
  }

  async initialize(signal?: AbortSignal): Promise<SpotlightInitializeResponse> {
    const manifest = await this.manifest();
    const subjectId =
      typeof this.options.subjectId === "function"
        ? (this.options.subjectId() ?? "")
        : (this.options.subjectId ?? "");
    const catalogRev = this.options.scope?.catalogRevision ?? 0;
    const cacheKey = [
      this.http.getBase(),
      this.options.tenantId ?? "",
      this.options.projectId,
      subjectId,
      manifest.frontendBuildId,
      manifest.manifestDigest,
      catalogRev,
      this.options.skillVersion ?? "",
      this.serverConfigRevision ?? "",
    ].join("::");
    if (this.initialization && this.initializedCacheKey === cacheKey) {
      return this.initialization;
    }
    this.initializedCacheKey = cacheKey;
    const normalizedSkills = normalizeSkills(this.resolveSkills());
    const wantActiveToolRefs =
      this.options.activeToolRefs ?? Boolean(this.options.scope);
    this.initialization = this.http
      .postJson<SpotlightInitializeResponse>(
        "/v1/initialize",
        {
          protocolVersion: SPOTLIGHT_APP_PROTOCOL_V1,
          projectId: this.options.projectId,
          ...(this.options.environmentId
            ? { environmentId: this.options.environmentId }
            : {}),
          ...(this.options.instanceId
            ? { instanceId: this.options.instanceId }
            : {}),
          ...(this.options.skillVersion
            ? { skillVersion: this.options.skillVersion }
            : {}),
          ...(this.serverConfigRevision
            ? { configRevision: this.serverConfigRevision }
            : {}),
          clientInfo: {
            name: this.options.clientInfo?.name ?? "spotlight-typescript",
            title: this.options.clientInfo?.title,
            version: this.options.clientInfo?.version ?? "1.2.0",
          },
          capabilities: defaultSpotlightClientCapabilities({
            activeToolRefs: wantActiveToolRefs,
          }),
          toolManifest: manifest,
          skills: normalizedSkills.registrations,
          skillDefinitions: normalizedSkills.definitions,
        },
        signal,
      )
      .then((response) => {
        this.capabilitySessionId = response.capabilitySession.id;
        this.negotiatedActiveToolRefs =
          wantActiveToolRefs && response.capabilities?.activeToolRefs === true;
        this.serverConfigRevision = response.configRevision ?? null;
        return response;
      })
      .catch((error) => {
        this.initialization = null;
        this.capabilitySessionId = null;
        this.negotiatedActiveToolRefs = false;
        throw error;
      });
    return this.initialization;
  }

  invalidateInitialization(): void {
    this.initialization = null;
    this.initializedCacheKey = null;
    this.capabilitySessionId = null;
    this.negotiatedActiveToolRefs = false;
  }

  async startThread(
    threadId?: string,
    signal?: AbortSignal,
  ): Promise<SpotlightThread> {
    await this.initialize(signal);
    const response = await this.http.postJson<{ thread: SpotlightThread }>(
      "/v1/threads",
      { projectId: this.options.projectId, threadId },
      signal,
    );
    return response.thread;
  }

  thread(threadId?: string): SpotlightThreadHandle {
    let resolvedId = threadId;
    return {
      get id() {
        return resolvedId;
      },
      run: async (input, options = {}) => {
        const result = await this.run(input, {
          ...options,
          threadId: resolvedId,
        });
        resolvedId = result.thread.id;
        return result;
      },
    };
  }

  async listThreads(signal?: AbortSignal): Promise<SpotlightThread[]> {
    const response = await this.http.getJson<{ threads: SpotlightThread[] }>(
      "/v1/threads",
      signal,
    );
    return response.threads;
  }

  async forkThread(
    threadId: string,
    signal?: AbortSignal,
  ): Promise<SpotlightThread> {
    const response = await this.http.postJson<{ thread: SpotlightThread }>(
      `/v1/threads/${encodeURIComponent(threadId)}/fork`,
      {},
      signal,
    );
    return response.thread;
  }

  async startTurn(
    threadId: string,
    request: SpotlightTurnStartRequest,
    signal?: AbortSignal,
  ): Promise<SpotlightTurn> {
    await this.initialize(signal);
    const start = () =>
      this.http.postJson<{ turn: SpotlightTurn }>(
        `/v1/threads/${encodeURIComponent(threadId)}/turns`,
        {
          ...request,
          capabilitySessionId:
            request.capabilitySessionId ?? this.capabilitySessionId,
        },
        signal,
      );
    try {
      return (await start()).turn;
    } catch (error) {
      if (
        !(error instanceof SpotlightHttpError) ||
        error.code !== "CAPABILITY_SESSION_EXPIRED"
      ) {
        throw error;
      }
      this.initialization = null;
      this.capabilitySessionId = null;
      await this.initialize(signal);
      return (await start()).turn;
    }
  }

  async run(
    input: string,
    options: SpotlightRunOptions = {},
  ): Promise<SpotlightRunResult> {
    const { signal, threadId, onEvent, onDelta, ...request } = options;
    const scope = this.options.scope;
    const configuredTools = this.resolveTools();

    const thread = await this.startThread(threadId, signal);

    let turnRequest: SpotlightTurnStartRequest = { ...request, input };
    let activeRevision = 0;
    let activeNameSet = new Set<string>();

    if (scope) {
      const uiContext =
        request.uiContext ??
        scope.composeEffectiveUiContext(this.options.getUiContext);
      const activeDescriptors = scope.collectActiveToolDescriptors(
        configuredTools,
        (uiContext ?? {}) as Record<string, unknown>,
      );
      activeNameSet = new Set(activeDescriptors.map((d) => d.name));
      if (this.negotiatedActiveToolRefs) {
        const { activeTools: _omitLegacy, ...rest } = turnRequest;
        turnRequest = {
          ...rest,
          uiContext,
          scopeId: scope.id,
          activeToolNames: [...activeNameSet].sort(),
          activeToolRevision: 0,
        };
      } else {
        turnRequest = {
          ...turnRequest,
          uiContext,
          activeTools: activeDescriptors,
        };
      }
    }

    const turn = await this.startTurn(thread.id, turnRequest, signal);
    let lastExecSnapshot: {
      uiContext?: AgentUiContext;
      activeDescriptors?: import("@inupedia/spotlight-protocol").FrontendToolDescriptorV1[];
    } | null = null;

    const outcome = await executeSpotlightTurnStream({
      turnId: turn.id,
      stream: this.streamTurn(turn.id, signal),
      signal,
      onEvent,
      onDelta,
      approveTool: this.options.approveTool,
      answerQuestion: this.options.answerQuestion,
      executeTool: async ({ turnId, item, reportProgress, signal: runSig }) => {
        lastExecSnapshot = null;
        if (this.options.executeTool) {
          return this.options.executeTool({
            turnId,
            item,
            reportProgress,
            signal: runSig,
          });
        }
        if (scope) {
          const exec = await executeScopedSpotlightTool({
            scope,
            configuredTools: this.resolveTools(),
            getBaseUiContext: this.options.getUiContext,
            toolName: item.tool,
            input: item.arguments,
            reportProgress,
            signal: runSig,
            legacyGlobalReadyWait: this.options.legacyGlobalReadyWait,
          });
          lastExecSnapshot = {
            uiContext: exec.uiContext,
            activeDescriptors: exec.activeDescriptors,
          };
          return exec.envelope.success
            ? { success: true, output: exec.envelope }
            : {
                success: false,
                error: exec.envelope.error.message,
                errorCode: exec.envelope.error.code,
              };
        }
        if (this.toolRegistry?.has(item.tool)) {
          const result = await this.toolRegistry.executeResult(
            item.tool,
            item.arguments,
            {
              reportProgress,
              signal: runSig,
            },
          );
          return result.success
            ? { success: true, output: result }
            : {
                success: false,
                error: result.error.message,
                errorCode: result.error.code,
              };
        }
        return {
          success: false,
          error: `Client tool is not registered: ${item.tool}`,
        };
      },
      afterToolExecuted: scope
        ? async () => {
            const snapshot = lastExecSnapshot;
            const uiContext =
              snapshot?.uiContext ??
              scope.composeEffectiveUiContext(this.options.getUiContext);
            const activeDescriptors =
              snapshot?.activeDescriptors ??
              scope.collectActiveToolDescriptors(
                this.resolveTools(),
                (uiContext ?? {}) as Record<string, unknown>,
              );
            const nextNames = new Set(activeDescriptors.map((d) => d.name));
            if (this.negotiatedActiveToolRefs) {
              const delta = computeActiveToolDelta({
                scopeId: scope.id,
                previousNames: activeNameSet,
                nextNames,
                baseRevision: activeRevision,
              });
              if (delta) {
                activeRevision = delta.revision;
                activeNameSet = nextNames;
                return {
                  uiContext,
                  scopeId: scope.id,
                  activeToolDelta: delta,
                };
              }
              return { uiContext, scopeId: scope.id };
            }
            const changed =
              nextNames.size !== activeNameSet.size ||
              [...nextNames].some((n) => !activeNameSet.has(n));
            if (changed) {
              activeNameSet = nextNames;
              return { uiContext, activeTools: activeDescriptors };
            }
            return { uiContext };
          }
        : undefined,
      submitToolApproval: (id, approval, sig) =>
        this.submitToolApproval(id, approval, sig),
      submitToolProgress: (id, progress, sig) =>
        this.submitToolProgress(id, progress, sig),
      submitToolResult: async (id, res, sig) => {
        try {
          const ack = await this.submitToolResult(id, res, sig);
          if (typeof ack.acceptedRevision === "number") {
            activeRevision = ack.acceptedRevision;
          }
          return ack;
        } catch (error) {
          if (
            scope &&
            this.negotiatedActiveToolRefs &&
            error instanceof SpotlightHttpError &&
            error.code === "ACTIVE_SET_STALE"
          ) {
            // Re-read current page snapshot and resync before retrying result submission
            const freshUi = scope.composeEffectiveUiContext(
              this.options.getUiContext,
            );
            const freshTools = scope.collectActiveToolDescriptors(
              this.resolveTools(),
              (freshUi ?? {}) as Record<string, unknown>,
            );
            const freshNames = freshTools.map((t) => t.name).sort();
            const detailsRecord =
              error.details && typeof error.details === "object"
                ? (error.details as Record<string, unknown>)
                : null;
            const serverRev =
              typeof detailsRecord?.currentRevision === "number"
                ? detailsRecord.currentRevision
                : activeRevision;
            const resynced = await this.resyncActiveTools(
              id,
              {
                scopeId: scope.id,
                baseRevision: serverRev,
                revision: serverRev + 1,
                activeToolNames: freshNames,
              },
              sig,
            );
            activeRevision = resynced.acceptedRevision;
            activeNameSet = new Set(freshNames);
            const { activeToolDelta: _dropStale, ...withoutDelta } = res;
            return this.submitToolResult(
              id,
              {
                ...withoutDelta,
                uiContext: freshUi,
                scopeId: scope.id,
                activeToolNames: freshNames,
                activeToolRevision: activeRevision,
              },
              sig,
            );
          }
          throw error;
        }
      },
      submitUserQuestionAnswer: (id, answer, sig) =>
        this.submitUserQuestionAnswer(id, answer, sig),
    });
    if (outcome.failedError) {
      throw new Error(outcome.failedError.message);
    }
    return {
      thread,
      turn,
      events: outcome.events,
      items: outcome.items,
      finalResponse: outcome.finalResponse,
      summary: outcome.summary,
    };
  }

  async *streamTurn(
    turnId: string,
    signal?: AbortSignal,
  ): AsyncGenerator<SpotlightTurnEvent> {
    let lastSeq = 0;
    let reconnects = 0;
    while (!signal?.aborted) {
      const query = lastSeq > 0 ? `?lastEventId=${lastSeq}` : "";
      let response: Response;
      try {
        response = await fetch(
          `${this.http.getBase()}/v1/turns/${encodeURIComponent(turnId)}/events${query}`,
          { headers: await this.http.resolveHeaders(), signal },
        );
      } catch (error) {
        if (signal?.aborted) throw error;
        reconnects += 1;
        if (reconnects > 6) throw error;
        await wait(reconnectDelay(reconnects - 1));
        continue;
      }
      if (response.status === 410) {
        throw new Error("Spotlight 后端已不再保留这次 Turn，请重新提问。");
      }
      if (!response.ok || !response.body) {
        throw new Error(`Spotlight Turn 事件流连接失败：${response.status}`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let terminal = false;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const parsed = parseSseFrames(buffer);
          buffer = parsed.rest;
          for (const event of parsed.events) {
            if (event.seq <= lastSeq) continue;
            lastSeq = event.seq;
            yield event;
            if (
              event.type === "turn.completed" ||
              event.type === "turn.failed"
            ) {
              terminal = true;
              return;
            }
          }
        }
      } finally {
        reader.releaseLock();
      }
      if (terminal || signal?.aborted) return;
      reconnects += 1;
      if (reconnects > 6) {
        throw new Error("Spotlight Turn 事件流多次重连失败，请重试。");
      }
      await wait(reconnectDelay(reconnects - 1));
    }
  }

  submitToolResult(
    turnId: string,
    result: HostToolResultRequest,
    signal?: AbortSignal,
  ): Promise<HostToolResultResponse> {
    return this.http.postJson<HostToolResultResponse>(
      `/v1/turns/${encodeURIComponent(turnId)}/tool-results`,
      result,
      signal,
    );
  }

  resyncActiveTools(
    turnId: string,
    payload: SpotlightActiveToolsResyncRequest,
    signal?: AbortSignal,
  ): Promise<SpotlightActiveToolsResyncResponse> {
    return this.http.postJson<SpotlightActiveToolsResyncResponse>(
      `/v1/turns/${encodeURIComponent(turnId)}/active-tools`,
      payload,
      signal,
    );
  }

  submitToolProgress(
    turnId: string,
    progress: HostToolProgressRequest,
    signal?: AbortSignal,
  ): Promise<{ ok: true }> {
    return this.http.postJson(
      `/v1/turns/${encodeURIComponent(turnId)}/tool-progress`,
      progress,
      signal,
    );
  }

  submitToolApproval(
    turnId: string,
    approval: SpotlightToolApprovalRequest,
    signal?: AbortSignal,
  ): Promise<SpotlightToolApprovalResponse> {
    return this.http.postJson(
      `/v1/turns/${encodeURIComponent(turnId)}/approvals`,
      approval,
      signal,
    );
  }

  submitUserQuestionAnswer(
    turnId: string,
    answer: SpotlightUserQuestionAnswerRequest,
    signal?: AbortSignal,
  ): Promise<{ ok: true }> {
    return this.http.postJson(
      `/v1/turns/${encodeURIComponent(turnId)}/questions`,
      answer,
      signal,
    );
  }

  async cancelTurn(turnId: string): Promise<void> {
    await fetch(
      `${this.http.getBase()}/v1/turns/${encodeURIComponent(turnId)}`,
      { method: "DELETE", headers: await this.http.resolveHeaders() },
    );
  }
}

export function createSpotlightAppClient(
  options: SpotlightAppClientOptions,
): SpotlightAppClient {
  return new SpotlightAppClient(options);
}
