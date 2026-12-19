import {
  createNotReadyToolFailure,
  type AgentUiContext,
  type FrontendToolDescriptorV1,
  type SpotlightActiveToolDeltaV1,
  type SpotlightToolResultEnvelope,
} from "@inupedia/spotlight-protocol";
import {
  createClientToolRegistry,
  type ClientTool,
  type ClientToolExecutionContext,
} from "../clientTool.js";
import type { SpotlightScope } from "./scope.js";

export interface ScopedToolExecutionOptions {
  scope: SpotlightScope;
  configuredTools: readonly ClientTool[];
  getBaseUiContext?: () => AgentUiContext | undefined;
  toolName: string;
  input: unknown;
  reportProgress?: (summary: string) => void;
  signal?: AbortSignal;
  /** Optional legacy compatibility toggle: wait for ALL barriers after execution (1.1.1 behavior). */
  legacyGlobalReadyWait?: boolean;
  /** Default timeout for `waitFor` / legacy global ready wait. */
  defaultReadyTimeoutMs?: number;
}

export interface ScopedToolExecutionOutcome {
  envelope: SpotlightToolResultEnvelope;
  uiContext: AgentUiContext;
  activeDescriptors: FrontendToolDescriptorV1[];
  actionDispatched: boolean;
}

/**
 * Unified scoped tool executor shared by Core (`SpotlightAppClient`), Vue, React,
 * and Vanilla adapters (T05 + T06):
 * 1. Re-validates scope visibility, `enabled()`, `when()`, and `requiresReady` right before execution.
 * 2. Executes the tool with a shared AbortSignal.
 * 3. Flushes framework state once (`scope.flush()`).
 * 4. Awaits ONLY the tool's declared `effects.waitFor` conditions (never unrelated engines).
 * 5. Returns structured `not_ready` with `actionDispatched: true` if a post-condition times out.
 */
export async function executeScopedSpotlightTool(
  options: ScopedToolExecutionOptions,
): Promise<ScopedToolExecutionOutcome> {
  const {
    scope,
    configuredTools,
    getBaseUiContext,
    toolName,
    input,
    reportProgress,
    signal,
    legacyGlobalReadyWait = false,
    defaultReadyTimeoutMs = 5_000,
  } = options;

  const currentUiContext = scope.composeEffectiveUiContext(getBaseUiContext);
  const resolved = scope.resolveExecutableTool(
    toolName,
    configuredTools,
    currentUiContext as Record<string, unknown>,
  );

  if (!resolved.tool) {
    if (resolved.diagnostic.reason === "not_ready") {
      const missing = resolved.diagnostic.missingReadyConditions?.[0] ?? "unknown";
      return {
        envelope: createNotReadyToolFailure({
          conditionName: missing,
          elapsedMs: 0,
          actionDispatched: false,
          phase: "requiresReady",
        }),
        uiContext: currentUiContext,
        activeDescriptors: scope.collectActiveToolDescriptors(
          configuredTools,
          currentUiContext as Record<string, unknown>,
        ),
        actionDispatched: false,
      };
    }

    const code =
      resolved.diagnostic.reason === "unregistered"
        ? "UNKNOWN_TOOL"
        : "TOOL_NOT_ACTIVE";
    const reasonText =
      resolved.diagnostic.reason === "disabled"
        ? `Tool "${toolName}" is currently disabled or unauthorized in this scope.`
        : resolved.diagnostic.reason === "when_false"
          ? `Tool "${toolName}" is not active in the current UI context.`
          : `Client tool is not registered: ${toolName}`;
    return {
      envelope: {
        success: false,
        error: {
          code,
          message: reasonText,
          retryable: false,
          details: { diagnostic: resolved.diagnostic },
        },
      },
      uiContext: currentUiContext,
      activeDescriptors: scope.collectActiveToolDescriptors(
        configuredTools,
        currentUiContext as Record<string, unknown>,
      ),
      actionDispatched: false,
    };
  }

  if (signal?.aborted) {
    return {
      envelope: {
        success: false,
        error: {
          code: "TOOL_RUN_FAILED",
          message: `Tool "${toolName}" execution was aborted before dispatch.`,
          retryable: false,
        },
      },
      uiContext: currentUiContext,
      activeDescriptors: scope.collectActiveToolDescriptors(
        configuredTools,
        currentUiContext as Record<string, unknown>,
      ),
      actionDispatched: false,
    };
  }

  const singleRegistry = createClientToolRegistry([resolved.tool]);
  const ctx: ClientToolExecutionContext | undefined =
    reportProgress || signal
      ? {
          reportProgress: (summary) => reportProgress?.(summary),
          signal,
        }
      : undefined;

  const envelope = await singleRegistry.executeResult(toolName, input, ctx);
  const actionDispatched =
    envelope.success || envelope.error.code !== "TOOL_INPUT_INVALID";

  // Flush framework rendering once before inspecting post-conditions or new tools
  await scope.flush();

  // Wait ONLY for this action's declared post-conditions (`effects.waitFor`),
  // or fall back to legacy global barrier wait when explicitly enabled.
  const waitForNames = resolved.effects?.waitFor ?? [];
  if (envelope.success && waitForNames.length > 0) {
    const waitResult = await scope.waitForConditions(waitForNames, {
      timeoutMs: resolved.effects?.timeoutMs ?? defaultReadyTimeoutMs,
      signal,
    });
    const nextUiContext = scope.composeEffectiveUiContext(getBaseUiContext);
    const nextActiveDescriptors = scope.collectActiveToolDescriptors(
      configuredTools,
      nextUiContext as Record<string, unknown>,
    );
    if (!waitResult.ready) {
      return {
        envelope: createNotReadyToolFailure({
          conditionName: waitResult.timedOut[0] ?? waitForNames[0]!,
          elapsedMs: waitResult.elapsedMs,
          actionDispatched: true,
          phase: "waitFor",
        }),
        uiContext: nextUiContext,
        activeDescriptors: nextActiveDescriptors,
        actionDispatched: true,
      };
    }
    return {
      envelope,
      uiContext: nextUiContext,
      activeDescriptors: nextActiveDescriptors,
      actionDispatched: true,
    };
  }

  if (legacyGlobalReadyWait) {
    await scope.waitForReady({
      timeoutMs: defaultReadyTimeoutMs,
      signal,
    });
  }

  const nextUiContext = scope.composeEffectiveUiContext(getBaseUiContext);
  const nextActiveDescriptors = scope.collectActiveToolDescriptors(
    configuredTools,
    nextUiContext as Record<string, unknown>,
  );

  return {
    envelope,
    uiContext: nextUiContext,
    activeDescriptors: nextActiveDescriptors,
    actionDispatched,
  };
}

/**
 * Computes an atomic `SpotlightActiveToolDeltaV1` between two active tool name sets.
 * Returns `null` when nothing changed so unchanged deltas are omitted on the wire.
 */
export function computeActiveToolDelta(options: {
  scopeId: string;
  previousNames: ReadonlySet<string>;
  nextNames: ReadonlySet<string>;
  baseRevision: number;
}): SpotlightActiveToolDeltaV1 | null {
  const add: string[] = [];
  const remove: string[] = [];

  for (const name of options.nextNames) {
    if (!options.previousNames.has(name)) {
      add.push(name);
    }
  }
  for (const name of options.previousNames) {
    if (!options.nextNames.has(name)) {
      remove.push(name);
    }
  }

  if (add.length === 0 && remove.length === 0) {
    return null;
  }

  add.sort();
  remove.sort();
  return {
    scopeId: options.scopeId,
    baseRevision: options.baseRevision,
    revision: options.baseRevision + 1,
    ...(add.length > 0 ? { add } : {}),
    ...(remove.length > 0 ? { remove } : {}),
  };
}
