import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import type { JsonValue } from "@deepseek-ai/dsh-util-values";
import {
  isSpotlightToolResultEnvelope,
  validateJsonSchemaValue,
  type AgentUiContext,
  type FrontendToolDescriptorV1,
  type HostToolResultRequest,
} from "@inupedia/spotlight-protocol";
import { normalizeClientToolInputDetailed } from "../toolInputNormalizer.js";

const RESERVED_DSH_TOOL_NAMES = new Set([
  "run_code",
  "ask_user_question",
  "skill",
  "project_knowledge_search",
  "web_search",
  "user_memory_recall",
  "user_memory_save",
  "user_memory_forget",
]);

export interface ActiveTurnBrowserBridge {
  dispatchBrowserTool(params: {
    callId: string;
    descriptor: FrontendToolDescriptorV1;
    input: Record<string, unknown>;
    signal: AbortSignal;
  }): Promise<HostToolResultRequest>;
  onUiContextUpdated?(uiContext: AgentUiContext): void;
  onToolInvoked?(descriptor: FrontendToolDescriptorV1, input: Record<string, unknown>): void;
}

interface MountedToolEntry {
  digest: string;
  descriptor: FrontendToolDescriptorV1;
  dispose: () => void;
}

function toLosslessJson(value: unknown): JsonValue {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value)) as JsonValue;
  } catch {
    return String(value);
  }
}

function unwrapBrowserToolOutput(rawOutput: unknown): JsonValue {
  if (isSpotlightToolResultEnvelope(rawOutput)) {
    if (!rawOutput.success) {
      return toLosslessJson({
        ok: false,
        error: rawOutput.error,
      });
    }
    if (rawOutput.data !== undefined) {
      const textItems = rawOutput.content
        .filter((item): item is { type: "text"; text: string } => item.type === "text")
        .map((item) => item.text.trim())
        .filter(Boolean);
      if (textItems.length > 0) {
        return toLosslessJson({
          message: textItems.join("\n"),
          data: rawOutput.data,
        });
      }
      return toLosslessJson(rawOutput.data);
    }
    const textItems = rawOutput.content
      .filter((item): item is { type: "text"; text: string } => item.type === "text")
      .map((item) => item.text.trim())
      .filter(Boolean);
    if (textItems.length === 1) return textItems[0]!;
    if (textItems.length > 1) return textItems.join("\n");
    return toLosslessJson(rawOutput.content);
  }
  return toLosslessJson(rawOutput ?? { ok: true });
}

function sanitizeInputParameters(
  rawSchema: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!rawSchema || typeof rawSchema !== "object") {
    return { type: "object", properties: {} };
  }
  if (rawSchema.type !== "object") {
    return {
      type: "object",
      properties:
        rawSchema.properties && typeof rawSchema.properties === "object"
          ? rawSchema.properties
          : {},
    };
  }
  return {
    ...rawSchema,
    properties:
      rawSchema.properties && typeof rawSchema.properties === "object"
        ? rawSchema.properties
        : {},
  };
}

/**
 * Per-Agent (`agent.ctx`) Dynamic Frontend Tools Plugin.
 *
 * - Registers only the tools currently active for this browser session.
 * - Supports live mid-turn updates (`syncTools`): when Step 1 opens a dialog/route
 *   and the browser piggybacks `activeTools` on `POST /tool-results`, newly mounted
 *   component tools are immediately registered into `agent.ctx.tools` before `execute`
 *   resolves, so Step 2 of the same DSH `AgentLoop` turn can invoke them directly.
 * - Enforces strict agent & turn binding so unscoped tool lookups can never execute
 *   another user's browser functions.
 */
export class SpotlightFrontendToolsController {
  private readonly mounted = new Map<string, MountedToolEntry>();
  private activeBridge: ActiveTurnBrowserBridge | null = null;

  constructor(
    private readonly agentCtx: Context,
    private readonly boundAgent: Agent,
  ) {}

  attachTurnBridge(bridge: ActiveTurnBrowserBridge): () => void {
    this.activeBridge = bridge;
    return () => {
      if (this.activeBridge === bridge) {
        this.activeBridge = null;
      }
    };
  }

  getDescriptor(name: string): FrontendToolDescriptorV1 | undefined {
    return this.mounted.get(name)?.descriptor;
  }

  listToolNames(): string[] {
    return [...this.mounted.keys()];
  }

  syncTools(descriptors: readonly FrontendToolDescriptorV1[]): void {
    const incoming = new Map<string, FrontendToolDescriptorV1>();
    for (const descriptor of descriptors) {
      const name = descriptor.name?.trim();
      if (!name || RESERVED_DSH_TOOL_NAMES.has(name)) continue;
      incoming.set(name, descriptor);
    }

    for (const [name, entry] of [...this.mounted.entries()]) {
      if (!incoming.has(name)) {
        entry.dispose();
        this.mounted.delete(name);
      }
    }

    for (const [name, descriptor] of incoming.entries()) {
      const digest = JSON.stringify([
        descriptor.name,
        descriptor.description,
        descriptor.sideEffect,
        descriptor.riskLevel,
        descriptor.requiresConfirmation,
        descriptor.inputSchema,
      ]);
      const existing = this.mounted.get(name);
      if (existing && existing.digest === digest) {
        existing.descriptor = descriptor;
        continue;
      }
      if (existing) {
        existing.dispose();
        this.mounted.delete(name);
      }
      const definition = this.buildToolDefinition(descriptor);
      const dispose = this.agentCtx.tools.register(definition);
      this.mounted.set(name, { digest, descriptor, dispose });
    }
  }

  private buildToolDefinition(
    descriptor: FrontendToolDescriptorV1,
  ): ToolDefinition {
    const parameters = sanitizeInputParameters(
      descriptor.inputSchema as Record<string, unknown> | undefined,
    );
    const descriptionParts = [descriptor.description?.trim() || descriptor.name];
    if (descriptor.requiresConfirmation || descriptor.riskLevel === "high") {
      descriptionParts.push("（高风险操作，执行时受宿主审批与权限策略保护）");
    }

    return {
      name: descriptor.name,
      description: descriptionParts.join(""),
      parameters,
      host: "independent",
      isConcurrencySafe: () => descriptor.sideEffect === "none",
      output: {
        schema: {},
        render: (_args, value) => [
          {
            type: "text",
            text:
              typeof value === "string" ? value : JSON.stringify(value ?? null),
          },
        ],
      },
      execute: async (rawArgs, exec) => {
        if (exec.agent !== this.boundAgent) {
          throw new Error(
            `SECURITY_SCOPE_MISMATCH: tool "${descriptor.name}" refused execution outside its owning Agent scope.`,
          );
        }
        const bridge = this.activeBridge;
        if (!bridge) {
          throw new Error(
            `BROWSER_BRIDGE_DETACHED: tool "${descriptor.name}" cannot run without an active browser turn.`,
          );
        }

        const recordArgs =
          rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, unknown>)
            : {};
        const normalized = normalizeClientToolInputDetailed(
          descriptor,
          recordArgs,
        );
        const validation = validateJsonSchemaValue(
          normalized.input,
          descriptor.inputSchema,
        );
        if (!validation.valid) {
          return toLosslessJson({
            ok: false,
            errorCode: "INVALID_TOOL_ARGUMENTS",
            error: `参数不符合 ${descriptor.name} Schema: ${validation.issues
              .map((issue) => `${issue.path} ${issue.message}`)
              .join("; ")}`,
          });
        }

        bridge.onToolInvoked?.(descriptor, normalized.input);

        const response = await bridge.dispatchBrowserTool({
          callId: String(exec.callId),
          descriptor,
          input: normalized.input,
          signal: exec.signal,
        });

        if (response.uiContext) {
          bridge.onUiContextUpdated?.(response.uiContext);
        }
        if (Array.isArray(response.activeTools)) {
          this.syncTools(response.activeTools);
        }

        if (!response.success) {
          return toLosslessJson({
            ok: false,
            errorCode: response.errorCode ?? "BROWSER_TOOL_FAILED",
            error: response.error ?? `前端工具 ${descriptor.name} 执行失败`,
            ...(response.output !== undefined
              ? { details: unwrapBrowserToolOutput(response.output) }
              : {}),
          });
        }

        return unwrapBrowserToolOutput(response.output);
      },
    };
  }

  dispose(): void {
    this.activeBridge = null;
    for (const entry of this.mounted.values()) {
      entry.dispose();
    }
    this.mounted.clear();
  }
}
