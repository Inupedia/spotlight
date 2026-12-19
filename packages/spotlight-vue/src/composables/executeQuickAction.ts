import {
  executeScopedSpotlightTool,
  type ScopedToolExecutionOutcome,
} from "@inupedia/spotlight-client/core";
import { getSpotlightConfig } from "../plugin.js";
import type { SpotlightQuickAction } from "../config.js";
import {
  resolveCurrentSpotlightScope,
  type SpotlightScope,
} from "../runtime/dynamicScope.js";

export interface ExecuteQuickActionOptions {
  /** Optional explicit SpotlightScope override. */
  scope?: SpotlightScope;
  /** Optional abort signal passed to the scoped tool executor. */
  signal?: AbortSignal;
  /** Optional progress callback forwarded to the tool execution context. */
  reportProgress?: (summary: string) => void;
  /** Optional override args merged on top of the configured quickAction.args. */
  args?: Record<string, unknown>;
}

/**
 * Execute a declarative `quickActions` entry (or inline action descriptor) through
 * the standard scoped tool authorization, validation, and readiness pipeline.
 */
export async function executeSpotlightQuickAction(
  actionOrId: string | SpotlightQuickAction,
  options: ExecuteQuickActionOptions = {},
): Promise<ScopedToolExecutionOutcome> {
  const scope = resolveCurrentSpotlightScope(options.scope);
  const config = getSpotlightConfig(scope);
  const action =
    typeof actionOrId === "string"
      ? (config.quickActions ?? []).find((item) => item.id === actionOrId)
      : actionOrId;

  if (!action) {
    return {
      envelope: {
        success: false,
        error: {
          code: "QUICK_ACTION_NOT_FOUND",
          message: `未找到快捷操作：${String(actionOrId)}`,
          retryable: false,
        },
      },
      uiContext: scope.composeEffectiveUiContext(config.getUiContext),
      activeDescriptors: [],
      actionDispatched: false,
    };
  }

  const configuredTools =
    typeof config.tools === "function"
      ? config.tools()
      : (config.tools ?? []);

  return executeScopedSpotlightTool({
    scope,
    configuredTools,
    getBaseUiContext: config.getUiContext,
    toolName: action.toolId,
    input: {
      ...(action.args ?? {}),
      ...(options.args ?? {}),
    },
    reportProgress: options.reportProgress,
    signal: options.signal,
    defaultReadyTimeoutMs: config.pageReadyTimeoutMs,
    legacyGlobalReadyWait: config.legacyGlobalReadyWait,
  });
}
