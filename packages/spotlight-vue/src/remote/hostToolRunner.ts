import { createClientToolManifest } from "@inupedia/spotlight-client";
import type {
  HostToolEffect,
  HostToolExecutionResult,
  RemoteHostToolCall,
} from "@inupedia/spotlight-protocol";
import {
  getSpotlightClientTools,
  getSpotlightConfig,
  resolveConfiguredStaticTools,
} from "../plugin.js";
import {
  collectAllActiveTools,
  resolveCurrentSpotlightScope,
  type SpotlightScope,
} from "../runtime/dynamicScope.js";
import type { HandlerApi } from "../store/pipeline/types.js";
import type { ToolResult } from "../types/toolResult.js";

export type RemoteToolCall = RemoteHostToolCall;

export async function ensureHostToolsManifest(
  signal?: AbortSignal,
  explicitScope?: SpotlightScope,
) {
  void signal;
  const scope = resolveCurrentSpotlightScope(explicitScope);
  const config = getSpotlightConfig(scope);
  const env = (
    import.meta as ImportMeta & { env?: Record<string, string | undefined> }
  ).env;
  const frontendBuildId =
    config.frontendBuildId?.trim() ||
    env?.VITE_BUILD_SHA?.trim() ||
    "development";
  const tools = collectAllActiveTools(
    resolveConfiguredStaticTools(config),
    scope,
  );
  const manifest = await createClientToolManifest({
    projectId: config.projectId,
    frontendBuildId,
    tools,
  });
  return manifest;
}

export async function executeRemoteHostTool(
  call: RemoteToolCall,
  _api: HandlerApi,
  options: {
    allowedHostNames?: Set<string>;
    hostEffect?: HostToolEffect;
    onProgress?: (summary: string) => void;
    signal?: AbortSignal;
    scope?: SpotlightScope;
  },
): Promise<ToolResult<unknown>> {
  const registry = getSpotlightClientTools(options.scope);

  if (!registry.has(call.name)) {
    return {
      success: false,
      error: `Client tool is not registered: ${call.name}`,
      errorCode: "UNKNOWN_TOOL",
      trace: [],
      executionTarget: "host",
    };
  }
  try {
    const result = await registry.executeResult(
      call.name,
      call.input,
      options.onProgress || options.signal
        ? {
            reportProgress: (summary) => options.onProgress?.(summary),
            signal: options.signal,
          }
        : undefined,
    );
    if (!result.success) {
      return {
        success: false,
        error: result.error.message,
        errorCode:
          result.error.code === "TOOL_INPUT_INVALID" ||
          result.error.code === "TOOL_OUTPUT_INVALID"
            ? result.error.code
            : "TOOL_RUN_FAILED",
        trace: [],
        executionTarget: "host",
      };
    }
    return {
      success: true,
      data: result,
      trace: [],
      executionTarget: "host",
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      errorCode: "TOOL_RUN_FAILED",
      trace: [],
      executionTarget: "host",
    };
  }
}

export type { HostToolExecutionResult };
