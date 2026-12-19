import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import type { JsonValue } from "@deepseek-ai/dsh-util-values";
import type {
  KnowledgeEvidence,
  ProjectPack,
  RunContext,
  SpotlightKnowledgeToolStreamEvent,
} from "../../contracts.js";
import type { SpotlightPreferenceStore } from "../preferenceStore.js";

export interface KnowledgeTurnObserver {
  getRunContext(): RunContext;
  getMemorySubjectId(): string | undefined;
  isMemoryEnabled(): boolean;
  onKnowledgeEvent(
    source: "knowledge" | "web",
    providerId: string,
    query: string,
    event:
      | { kind: "start"; callId: string; toolName: string; displayName: string }
      | { kind: "progress"; callId: string; toolName: string; displayName: string; summary: string }
      | {
          kind: "result";
          callId: string;
          toolName: string;
          displayName: string;
          success: boolean;
          items?: KnowledgeEvidence[];
          error?: string;
        },
  ): void;
  onServerToolEvent?(event: SpotlightKnowledgeToolStreamEvent): void;
  /** Shared execution policy gate for direct serverTool invocations (T18). */
  checkServerToolPolicy?(
    toolName: string,
    effect: "read" | "write",
  ): { allowed: boolean; reason?: string };
}

function toJsonValue(value: unknown): JsonValue {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value)) as JsonValue;
  } catch {
    return String(value);
  }
}

/**
 * Mounts project knowledge base (`project_knowledge_search`), web search (`web_search`),
 * user preference memory tools (`user_memory_recall` / `user_memory_save` / `user_memory_forget`),
 * and any custom `project.serverTools` as native DSH tools in `agent.ctx`.
 *
 * Because these live alongside frontend browser tools inside the same DSH `AgentLoop`,
 * the agent can naturally chain "query knowledge base → operate map/UI" in a single turn.
 */
export class SpotlightKnowledgeController {
  private readonly disposers: Array<() => void> = [];
  private activeObserver: KnowledgeTurnObserver | null = null;

  constructor(
    agentCtx: Context,
    private readonly boundAgent: Agent,
    private readonly project: ProjectPack,
    private readonly preferenceStore?: SpotlightPreferenceStore,
  ) {
    if (project.knowledgeProvider) {
      const provider = project.knowledgeProvider;
      this.disposers.push(
        agentCtx.tools.register(this.buildKnowledgeTool(provider.id)),
      );
    }

    if (project.webSearchProvider) {
      const provider = project.webSearchProvider;
      this.disposers.push(
        agentCtx.tools.register(this.buildWebSearchTool(provider.id)),
      );
    }

    if (preferenceStore) {
      for (const tool of this.buildPreferenceTools(preferenceStore)) {
        this.disposers.push(agentCtx.tools.register(tool));
      }
    }

    for (const serverTool of project.serverTools) {
      this.disposers.push(
        agentCtx.tools.register(this.buildCustomServerTool(serverTool)),
      );
    }
  }

  attachTurnObserver(observer: KnowledgeTurnObserver): () => void {
    this.activeObserver = observer;
    return () => {
      if (this.activeObserver === observer) {
        this.activeObserver = null;
      }
    };
  }

  private buildKnowledgeTool(providerId: string): ToolDefinition {
    const provider = this.project.knowledgeProvider!;
    return {
      name: "project_knowledge_search",
      description:
        "检索当前业务项目知识库（工程概况、设计参数、规章制度、内部文档与未公开业务事实）。当用户询问项目事实或需要先查参数再操作页面时调用。",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "检索关键词或完整业务问题",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 10,
            description: "返回证据条数上限，默认 5",
          },
        },
        required: ["query"],
      },
      host: "independent",
      isConcurrencySafe: () => true,
      output: {
        schema: {},
        render: (_args, val) => [{ type: "text", text: JSON.stringify(val) }],
      },
      execute: async (rawArgs, exec) => {
        if (exec.agent !== this.boundAgent) {
          throw new Error("SECURITY_SCOPE_MISMATCH");
        }
        const args = (rawArgs ?? {}) as { query?: unknown; limit?: unknown };
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) return { items: [], message: "query 不能为空" };
        const limit =
          typeof args.limit === "number" && Number.isFinite(args.limit)
            ? Math.min(Math.max(Math.trunc(args.limit), 1), 10)
            : 5;

        const observer = this.activeObserver;
        const callId = String(exec.callId);
        const displayName = "项目知识库检索";
        observer?.onKnowledgeEvent("knowledge", providerId, query, {
          kind: "start",
          callId,
          toolName: "project_knowledge_search",
          displayName,
        });

        try {
          const softTimeout = this.project.knowledgeSoftTimeoutMs;
          const signal =
            softTimeout && softTimeout > 0
              ? AbortSignal.any([
                  exec.signal,
                  AbortSignal.timeout(softTimeout),
                ])
              : exec.signal;
          const items = await provider.search({
            query,
            projectId: this.project.projectId,
            sessionId: String(this.boundAgent.id),
            limit,
            signal,
            onToolEvent: (ev) => {
              if (ev.type === "progress") {
                observer?.onKnowledgeEvent("knowledge", providerId, query, {
                  kind: "progress",
                  callId,
                  toolName: "project_knowledge_search",
                  displayName,
                  summary: ev.summary,
                });
              }
            },
          });
          observer?.onKnowledgeEvent("knowledge", providerId, query, {
            kind: "result",
            callId,
            toolName: "project_knowledge_search",
            displayName,
            success: true,
            items,
          });
          return toJsonValue({
            provider: providerId,
            count: items.length,
            items: items.map((item) => ({
              title: item.title,
              content: item.content,
              url: item.url,
              score: item.score,
            })),
          });
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          observer?.onKnowledgeEvent("knowledge", providerId, query, {
            kind: "result",
            callId,
            toolName: "project_knowledge_search",
            displayName,
            success: false,
            error: message,
          });
          return toJsonValue({
            provider: providerId,
            ok: false,
            error: message,
          });
        }
      },
    };
  }

  private buildWebSearchTool(providerId: string): ToolDefinition {
    const provider = this.project.webSearchProvider!;
    return {
      name: "web_search",
      description:
        "检索互联网公开信息、外部新闻、通用规范或项目知识库未收录的公开资料。",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "互联网搜索关键词",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 10,
          },
        },
        required: ["query"],
      },
      host: "independent",
      isConcurrencySafe: () => true,
      output: {
        schema: {},
        render: (_args, val) => [{ type: "text", text: JSON.stringify(val) }],
      },
      execute: async (rawArgs, exec) => {
        if (exec.agent !== this.boundAgent) {
          throw new Error("SECURITY_SCOPE_MISMATCH");
        }
        const args = (rawArgs ?? {}) as { query?: unknown; limit?: unknown };
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) return { items: [], message: "query 不能为空" };
        const limit =
          typeof args.limit === "number" && Number.isFinite(args.limit)
            ? Math.min(Math.max(Math.trunc(args.limit), 1), 10)
            : 5;

        const observer = this.activeObserver;
        const callId = String(exec.callId);
        const displayName = "互联网公开检索";
        observer?.onKnowledgeEvent("web", providerId, query, {
          kind: "start",
          callId,
          toolName: "web_search",
          displayName,
        });

        try {
          const items = await provider.search({
            query,
            projectId: this.project.projectId,
            sessionId: String(this.boundAgent.id),
            limit,
            signal: exec.signal,
          });
          observer?.onKnowledgeEvent("web", providerId, query, {
            kind: "result",
            callId,
            toolName: "web_search",
            displayName,
            success: true,
            items,
          });
          return toJsonValue({
            provider: providerId,
            count: items.length,
            items: items.map((item) => ({
              title: item.title,
              content: item.content,
              url: item.url,
            })),
          });
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          observer?.onKnowledgeEvent("web", providerId, query, {
            kind: "result",
            callId,
            toolName: "web_search",
            displayName,
            success: false,
            error: message,
          });
          return toJsonValue({
            provider: providerId,
            ok: false,
            error: message,
          });
        }
      },
    };
  }

  private buildPreferenceTools(
    store: SpotlightPreferenceStore,
  ): ToolDefinition[] {
    return [
      {
        name: "user_memory_save",
        description:
          "当用户明确要求“记住…”个人偏好、常用关注标段/视角或跨会话习惯时，持久化保存一条用户偏好。",
        parameters: {
          type: "object",
          properties: {
            key: {
              type: "string",
              description: "简短偏好键名，如 default_segment 或 preferred_view",
            },
            value: {
              type: "string",
              description: "要记住的偏好内容",
            },
          },
          required: ["key", "value"],
        },
        host: "independent",
        output: {
          schema: {},
          render: (_args, val) => [{ type: "text", text: JSON.stringify(val) }],
        },
        execute: async (rawArgs) => {
          const subjectId = this.activeObserver?.getMemorySubjectId();
          if (!subjectId) {
            return { ok: false, error: "当前会话未绑定可持久化用户身份" };
          }
          const args = (rawArgs ?? {}) as { key?: unknown; value?: unknown };
          const key = typeof args.key === "string" ? args.key.trim() : "";
          const value = typeof args.value === "string" ? args.value.trim() : "";
          if (!key || !value) {
            return { ok: false, error: "key 和 value 不能为空" };
          }
          const saved = store.save(this.project.projectId, subjectId, key, value);
          return toJsonValue({ ok: true, saved });
        },
      },
      {
        name: "user_memory_forget",
        description: "当用户明确要求“忘记…”某条已保存的个人偏好时删除它。",
        parameters: {
          type: "object",
          properties: {
            key: { type: "string", description: "要删除的偏好键名" },
          },
          required: ["key"],
        },
        host: "independent",
        output: {
          schema: {},
          render: (_args, val) => [{ type: "text", text: JSON.stringify(val) }],
        },
        execute: async (rawArgs) => {
          const subjectId = this.activeObserver?.getMemorySubjectId();
          if (!subjectId) {
            return { ok: false, error: "当前会话未绑定用户身份" };
          }
          const args = (rawArgs ?? {}) as { key?: unknown };
          const key = typeof args.key === "string" ? args.key.trim() : "";
          const deleted = key
            ? store.delete(this.project.projectId, subjectId, key)
            : false;
          return { ok: true, deleted };
        },
      },
      {
        name: "user_memory_recall",
        description: "查询当前用户已保存的跨会话个人偏好与习惯记录。",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "可选过滤关键词" },
          },
        },
        host: "independent",
        isConcurrencySafe: () => true,
        output: {
          schema: {},
          render: (_args, val) => [{ type: "text", text: JSON.stringify(val) }],
        },
        execute: async (rawArgs) => {
          const observer = this.activeObserver;
          const subjectId = observer?.getMemorySubjectId();
          if (!subjectId || observer?.isMemoryEnabled() === false) {
            return { items: [] };
          }
          const args = (rawArgs ?? {}) as { query?: unknown };
          const query = typeof args.query === "string" ? args.query : undefined;
          return toJsonValue({
            items: store.list(this.project.projectId, subjectId, query),
          });
        },
      },
    ];
  }

  private buildCustomServerTool(
    serverTool: ProjectPack["serverTools"][number],
  ): ToolDefinition {
    return {
      name: serverTool.name,
      description: serverTool.description,
      parameters:
        serverTool.schema && typeof serverTool.schema === "object"
          ? serverTool.schema
          : { type: "object", properties: {} },
      host: "independent",
      isConcurrencySafe: () => serverTool.metadata.effect === "read",
      output: {
        schema: {},
        render: (_args, val) => [{ type: "text", text: JSON.stringify(val) }],
      },
      execute: async (rawArgs, exec) => {
        if (exec.agent !== this.boundAgent || !this.activeObserver) {
          throw new Error("SERVER_TOOL_OUTSIDE_ACTIVE_TURN");
        }
        const gate = this.activeObserver.checkServerToolPolicy?.(
          serverTool.name,
          serverTool.metadata.effect === "read" ? "read" : "write",
        );
        if (gate && !gate.allowed) {
          throw new Error(
            `TOOL_POLICY_DENIED: ${gate.reason ?? `Server tool "${serverTool.name}" is blocked by policy`}`,
          );
        }
        const input =
          rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, unknown>)
            : {};
        const result = await serverTool.invoke(
          input,
          this.activeObserver.getRunContext(),
        );
        return toJsonValue(result);
      },
    };
  }

  dispose(): void {
    this.activeObserver = null;
    for (const dispose of this.disposers) dispose();
    this.disposers.length = 0;
  }
}
