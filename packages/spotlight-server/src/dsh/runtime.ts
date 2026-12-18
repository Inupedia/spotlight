import fs from "node:fs";
import path from "node:path";
import { Context, Service } from "@deepseek-ai/cordis";
import TimerPlugin from "@deepseek-ai/cordis-plugin-timer";
import { brandString } from "@deepseek-ai/dsh-brand";
import LlmRuntime, { type LlmAdapter } from "@deepseek-ai/dsh-llm";
import * as LlmRetry from "@deepseek-ai/dsh-llm-retry";
import SessionStore from "@deepseek-ai/dsh-session-store";
import PersistedSessionDataService from "@deepseek-ai/dsh-session-data-persisted";
import SessionProjectionRegistry from "@deepseek-ai/dsh-session-projection";
import type { SessionId } from "@deepseek-ai/dsh-session";
import * as SqlitePersistence from "@deepseek-ai/dsh-session-persistence-sqlite";
import * as CheckpointPolicy from "@deepseek-ai/dsh-session-checkpoint-policy";
import SystemPrompt from "@deepseek-ai/dsh-system-prompt";
import ToolRuntime from "@deepseek-ai/dsh-tools";
import * as NativeToolRegistry from "@deepseek-ai/dsh-tool-registry-native";
import SkillService from "@deepseek-ai/dsh-skill";
import * as ToolSkill from "@deepseek-ai/dsh-tool-skill";
import UserQuestionService from "@deepseek-ai/dsh-user-questions";
import * as ToolAskUser from "@deepseek-ai/dsh-tool-ask-user";
import ApprovalService from "@deepseek-ai/dsh-user-approval";
import TokenMeter from "@deepseek-ai/dsh-token-meter";
import ToolResultPruner from "@deepseek-ai/dsh-compaction-tool-result-pruner";
import BasicCompaction from "@deepseek-ai/dsh-compaction-basic";
import * as RepeatToolReminder from "@deepseek-ai/dsh-repeat-tool-reminder";
import * as TimeoutPolicy from "@deepseek-ai/dsh-tool-call-timeout-policy";
import AgentRegistry, {
  installModelSelection,
  type Agent,
  type AgentHandle,
  type AgentSetup,
} from "@deepseek-ai/dsh-agent";
import AgentLoop from "@deepseek-ai/dsh-agent-loop";
import {
  SpotlightOpenAiCompatAdapter,
  type SpotlightModelConfig,
} from "./openaiCompatAdapter.js";

export const SPOTLIGHT_DSH_PROVIDER = "spotlight";
const VIRTUAL_SPOTLIGHT_CWD = "/spotlight";

declare module "@deepseek-ai/cordis" {
  interface Context {
    workingDirectory: SpotlightVirtualWorkingDirectoryService;
  }
}

/**
 * Memory-only working directory service satisfying `@deepseek-ai/dsh-tool-skill`
 * without mounting `@deepseek-ai/dsh-fs` or touching the host filesystem.
 */
class SpotlightVirtualWorkingDirectoryService extends Service {
  readonly defaultDirectory = VIRTUAL_SPOTLIGHT_CWD;

  constructor(ctx: Context) {
    super(ctx, "workingDirectory");
  }

  get(): string {
    return this.defaultDirectory;
  }

  host(): undefined {
    return undefined;
  }

  async ensure(_agent?: unknown, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    return this.defaultDirectory;
  }
}

export interface SpotlightDshRuntimeOptions {
  /** Model adapter configuration (or supply a custom `llmAdapter` for tests). */
  modelConfig?: SpotlightModelConfig;
  /** Custom DSH LlmAdapter override (e.g. deterministic mock adapter in unit tests). */
  llmAdapter?: LlmAdapter;
  /** Default model id when a turn omits `model`. */
  defaultModel?: string;
  /** Directory for SQLite event-sourced DSH session logs. Omit for ephemeral in-memory sessions. */
  sessionsDir?: string;
  /** Base system persona prefix shared across sessions (KV-cache friendly). */
  personaPrefix?: string;
  /** Maximum parallel-safe read-only tool calls per step. Defaults to 4. */
  maxParallelToolCalls?: number;
  /** Idle TTL (ms) before an inactive DSH session handle is flushed and evicted from RAM. Defaults to 30 minutes. */
  sessionIdleTtlMs?: number;
  /** Maximum concurrent live DSH session handles kept in RAM (LRU eviction for idle handles). Defaults to 128. */
  maxLiveSessions?: number;
}

export interface ManagedSessionEntry<TMeta> {
  sessionId: SessionId;
  handle: AgentHandle;
  meta: TMeta;
  lastUsedAt: number;
  persisted: boolean;
  wasResumed: boolean;
  activeTurns: number;
}

const DEFAULT_SESSION_IDLE_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_LIVE_SESSIONS = 128;

export class SpotlightDshRuntime<TMeta = unknown> {
  private readonly liveSessions = new Map<string, ManagedSessionEntry<TMeta>>();
  private readonly inflightAcquires = new Map<
    string,
    Promise<ManagedSessionEntry<TMeta>>
  >();
  private readonly knownPersistedSessions = new Set<string>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  private constructor(
    public readonly ctx: Context,
    public readonly defaultModel: string,
    public readonly hasPersistence: boolean,
    public readonly sessionIdleTtlMs: number,
    public readonly maxLiveSessions: number,
  ) {
    if (sessionIdleTtlMs > 0 && Number.isFinite(sessionIdleTtlMs)) {
      const intervalMs = Math.min(
        60_000,
        Math.max(200, Math.floor(sessionIdleTtlMs / 2)),
      );
      this.sweepTimer = setInterval(() => {
        void this.evictIdleSessions().catch(() => {});
      }, intervalMs);
      this.sweepTimer.unref();
    }
  }

  static async create<TMeta = unknown>(
    options: SpotlightDshRuntimeOptions,
  ): Promise<SpotlightDshRuntime<TMeta>> {
    const ctx = new Context();
    const adapter =
      options.llmAdapter ??
      (options.modelConfig
        ? new SpotlightOpenAiCompatAdapter(options.modelConfig)
        : null);
    if (!adapter) {
      throw new Error(
        "SpotlightDshRuntime requires either modelConfig or llmAdapter",
      );
    }
    const defaultModel =
      options.defaultModel ?? options.modelConfig?.model ?? "deepseek-flash";

    await ctx.plugin(TimerPlugin);
    await ctx.plugin(LlmRuntime);
    ctx.llm.registerAdapter([SPOTLIGHT_DSH_PROVIDER], adapter);
    await ctx.plugin(SessionStore);

    const hasPersistence = Boolean(options.sessionsDir?.trim());
    if (hasPersistence && options.sessionsDir) {
      fs.mkdirSync(options.sessionsDir, { recursive: true });
      await ctx.plugin(SqlitePersistence, {
        root: path.resolve(options.sessionsDir),
        compression: "none",
      });
    }

    await ctx.plugin(PersistedSessionDataService);
    await ctx.plugin(SessionProjectionRegistry);
    await ctx.plugin(SpotlightVirtualWorkingDirectoryService);
    await ctx.plugin(SystemPrompt, {
      includeHarnessIdentity: false,
      includeRuntimeContext: false,
      personaPrefix:
        options.personaPrefix ??
        "你是嵌入在前端业务系统中的 Spotlight 智能助手，负责精准调用当前页面已授权的工具、查询知识数据并用简洁自然的中文回复用户。",
    });
    await ctx.plugin(ToolRuntime);
    await ctx.plugin(NativeToolRegistry);
    await ctx.plugin(SkillService);
    await ctx.plugin(UserQuestionService);
    await ctx.plugin(ToolAskUser);
    await ctx.plugin(ApprovalService, { policy: "ask" });
    await ctx.plugin(TokenMeter);
    await ctx.plugin(ToolResultPruner, {
      thresholdChars: 8192,
      headChars: 4096,
      tailChars: 1024,
    });
    await ctx.plugin(BasicCompaction);
    await ctx.plugin(RepeatToolReminder);
    await ctx.plugin(TimeoutPolicy);
    if (hasPersistence) {
      await ctx.plugin(CheckpointPolicy);
    }
    await ctx.plugin(AgentRegistry);
    await ctx.plugin(LlmRetry);
    await ctx.plugin(ToolSkill);
    await ctx.plugin(AgentLoop, {
      ...(options.maxParallelToolCalls !== undefined
        ? { maxParallelToolCalls: options.maxParallelToolCalls }
        : {}),
    });

    return new SpotlightDshRuntime<TMeta>(
      ctx,
      defaultModel,
      hasPersistence,
      options.sessionIdleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS,
      Math.max(1, options.maxLiveSessions ?? DEFAULT_MAX_LIVE_SESSIONS),
    );
  }

  /** Number of currently cached live DSH session handles in memory. */
  liveSessionCount(): number {
    return this.liveSessions.size;
  }

  beginTurn(sessionKey: string): void {
    const entry = this.liveSessions.get(sessionKey);
    if (!entry) return;
    entry.activeTurns += 1;
    entry.lastUsedAt = Date.now();
  }

  endTurn(sessionKey: string): void {
    const entry = this.liveSessions.get(sessionKey);
    if (!entry) return;
    entry.activeTurns = Math.max(0, entry.activeTurns - 1);
    entry.lastUsedAt = Date.now();
  }

  /**
   * Flush and release idle live sessions exceeding `sessionIdleTtlMs` or `maxLiveSessions`.
   * Sessions with `activeTurns > 0` are never evicted mid-turn.
   */
  async evictIdleSessions(now = Date.now()): Promise<number> {
    if (this.disposed || this.liveSessions.size === 0) return 0;
    const toEvict: string[] = [];

    if (this.sessionIdleTtlMs > 0) {
      for (const [key, entry] of this.liveSessions.entries()) {
        if (entry.activeTurns > 0) continue;
        if (now - entry.lastUsedAt >= this.sessionIdleTtlMs) {
          toEvict.push(key);
        }
      }
    }

    for (const key of toEvict) {
      await this.releaseSession(key);
    }

    if (this.liveSessions.size > this.maxLiveSessions) {
      const idleSorted = [...this.liveSessions.entries()]
        .filter(([, entry]) => entry.activeTurns === 0)
        .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
      while (
        this.liveSessions.size > this.maxLiveSessions &&
        idleSorted.length > 0
      ) {
        const [oldestKey] = idleSorted.shift()!;
        toEvict.push(oldestKey);
        await this.releaseSession(oldestKey);
      }
    }

    return toEvict.length;
  }

  /** Return names of globally mounted tools (for security audits: never bash/fs/terminal). */
  listGlobalToolNames(): string[] {
    return this.ctx.tools.getAll().map((tool) => tool.name);
  }

  getLiveSession(sessionKey: string): ManagedSessionEntry<TMeta> | undefined {
    return this.liveSessions.get(sessionKey);
  }

  /**
   * Acquire or resume a live scoped DSH Agent for `sessionKey`.
   * Each `sessionKey` gets an isolated `agent.ctx` (`ScopedLayers`) so browser
   * tools, UI context, and skills never leak across concurrent sessions/users.
   */
  async acquireSession(
    sessionKey: string,
    buildMetaAndSetup: (params: {
      sessionId: SessionId;
      isResume: boolean;
    }) => {
      meta: TMeta;
      model?: string;
      setup?: (agentCtx: Context, agent: Agent, meta: TMeta) => void | Promise<void>;
    },
  ): Promise<ManagedSessionEntry<TMeta>> {
    if (this.disposed) {
      throw new Error("SpotlightDshRuntime is disposed");
    }
    const existing = this.liveSessions.get(sessionKey);
    if (existing) {
      existing.lastUsedAt = Date.now();
      return existing;
    }
    const pending = this.inflightAcquires.get(sessionKey);
    if (pending) return pending;

    if (this.liveSessions.size >= this.maxLiveSessions) {
      await this.evictIdleSessions();
    }

    const promise = (async () => {
      const dshSessionId = brandString<SessionId>(
        sanitizeDshSessionId(sessionKey),
      );
      const canTryResume = this.hasPersistence;
      const prepared = buildMetaAndSetup({
        sessionId: dshSessionId,
        isResume: canTryResume,
      });
      const targetModel = prepared.model?.trim() || this.defaultModel;

      const composeSetup: AgentSetup = async (agentCtx, agent) => {
        installModelSelection(agentCtx);
        if (prepared.setup) {
          const fiber = agentCtx.plugin({
            name: "spotlight-session-scope",
            inject: [
              "tools",
              "systemPrompt",
              "skills",
              "approval",
              "userQuestions",
            ],
            async apply(scopedCtx: Context) {
              await prepared.setup?.(scopedCtx, agent, prepared.meta);
            },
          });
          await fiber.await();
        }
      };

      let handle: AgentHandle;
      let wasResumed = false;
      if (this.hasPersistence) {
        try {
          handle = await this.ctx.agents.resume({
            resumeSessionId: dshSessionId,
            agentOptions: {
              provider: SPOTLIGHT_DSH_PROVIDER,
              model: targetModel,
            },
            setup: composeSetup,
          });
          wasResumed = true;
        } catch {
          handle = await this.ctx.agents.create({
            sessionId: dshSessionId,
            agentOptions: {
              provider: SPOTLIGHT_DSH_PROVIDER,
              model: targetModel,
            },
            setup: composeSetup,
          });
        }
        this.knownPersistedSessions.add(dshSessionId);
      } else {
        handle = await this.ctx.agents.create({
          sessionId: dshSessionId,
          agentOptions: {
            provider: SPOTLIGHT_DSH_PROVIDER,
            model: targetModel,
          },
          setup: composeSetup,
        });
      }

      const entry: ManagedSessionEntry<TMeta> = {
        sessionId: dshSessionId,
        handle,
        meta: prepared.meta,
        lastUsedAt: Date.now(),
        persisted: this.hasPersistence,
        wasResumed,
        activeTurns: 0,
      };
      this.liveSessions.set(sessionKey, entry);
      if (this.liveSessions.size > this.maxLiveSessions) {
        void this.evictIdleSessions().catch(() => {});
      }
      return entry;
    })();

    this.inflightAcquires.set(sessionKey, promise);
    try {
      return await promise;
    } finally {
      this.inflightAcquires.delete(sessionKey);
    }
  }

  async flushSession(sessionKey: string): Promise<void> {
    const entry = this.liveSessions.get(sessionKey);
    if (!entry) return;
    await this.ctx.sessions.flush(entry.handle.agent.session);
  }

  /**
   * Fork a live or persisted DSH event-sourced session into `targetSessionKey`.
   * Used by `POST /v1/threads/:threadId/fork`.
   */
  async forkSession(
    sourceSessionKey: string,
    targetSessionKey: string,
  ): Promise<boolean> {
    const sourceId = brandString<SessionId>(
      sanitizeDshSessionId(sourceSessionKey),
    );
    const targetId = brandString<SessionId>(
      sanitizeDshSessionId(targetSessionKey),
    );
    if (sourceId === targetId) return false;

    const liveSource = this.liveSessions.get(sourceSessionKey);
    if (liveSource) {
      await this.ctx.sessions
        .flush(liveSource.handle.agent.session)
        .catch(() => {});
    }
    if (!this.hasPersistence) {
      return false;
    }

    try {
      const sourceData = await this.ctx.sessionData.open(sourceId, {
        mode: "read",
      });
      try {
        const forked = await (
          sourceData as unknown as {
            fork: (
              childId: SessionId,
            ) => Promise<{ flush(): Promise<void>; close(): Promise<void> }>;
          }
        ).fork(targetId);
        await forked.flush();
        await forked.close();
        this.knownPersistedSessions.add(targetId);
        return true;
      } finally {
        await (
          sourceData as unknown as { close?: () => Promise<void> }
        ).close?.().catch(() => {});
      }
    } catch {
      return false;
    }
  }

  async releaseSession(sessionKey: string): Promise<void> {
    const entry = this.liveSessions.get(sessionKey);
    if (!entry) return;
    this.liveSessions.delete(sessionKey);
    await this.ctx.sessions.flush(entry.handle.agent.session).catch(() => {});
    await entry.handle.dispose();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    const entries = [...this.liveSessions.values()];
    this.liveSessions.clear();
    for (const entry of entries) {
      await this.ctx.sessions.flush(entry.handle.agent.session).catch(() => {});
      await entry.handle.dispose().catch(() => {});
    }
    await this.ctx.fiber.dispose();
  }
}

export function sanitizeDshSessionId(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/gu, "_")
    .slice(0, 180);
  return cleaned || `session_${crypto.randomUUID()}`;
}
