import { createHash } from "node:crypto";
import {
  CAPABILITY_SECURITY_LIMITS_V1,
  deriveToolTier,
  isToolTierReplaySafe,
  type AgentUiContext,
  type FrontendToolDescriptorV1,
  type HostToolResultRequest,
  type SpotlightProjectPolicyV1,
  type SpotlightToolApprovalRequest,
  type SpotlightTurnPolicy,
} from "@inupedia/spotlight-protocol";
import type { TurnActiveToolTracker } from "./activeToolState.js";
import type { HostActionBridge, HostActionCall } from "./contracts.js";
import type { SpotlightDurableState } from "./durableState.js";
import { SpotlightPolicyEngine } from "./policy.js";
import { resolveTrustedActiveTools } from "./trustedTools.js";

const HOST_WATCHDOG_TICK_MS = 500;
const MAX_REMEMBERED_DENIED_IDS = 128;

export interface PendingHostAction {
  correlationId: string;
  call: HostActionCall;
  inputDigest: string;
  resolve: (result: HostToolResultRequest) => void;
  reject: (error: Error) => void;
  /** Milliseconds elapsed while a browser was attached AND approval was already granted. */
  connectedMs: number;
  startedAt: number;
  dispatches: number;
  replaySafe: boolean;
  approvalRequired: boolean;
  approvalGranted: boolean;
  approvalReason?: string;
}

export type CompleteHostActionResult =
  | {
      ok: true;
      status: "completed" | "already_denied" | "duplicate";
      acceptedRevision?: number;
    }
  | {
      ok: false;
      code:
        | "CLIENT_TOOL_CALL_NOT_FOUND"
        | "TOOL_APPROVAL_REQUIRED"
        | "ACTIVE_SET_STALE"
        | "CONFLICTING_DUPLICATE_RESULT"
        | "UNTRUSTED_TOOL_UPDATE"
        | "SCOPE_MISMATCH";
      message?: string;
      currentRevision?: number;
    };

export type DecideHostApprovalResult =
  | { ok: true; status: "approved" | "denied"; inputDigest: string }
  | {
      ok: false;
      code:
        | "CLIENT_TOOL_CALL_NOT_FOUND"
        | "APPROVAL_INPUT_DIGEST_MISMATCH";
    };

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

export function boundJsonBytes<T>(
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

export interface HostActionCoordinatorHooks {
  readonly runId: string;
  readonly policy: SpotlightPolicyEngine;
  readonly turnPolicy: SpotlightTurnPolicy | undefined;
  readonly trustedTools: ReadonlyMap<string, FrontendToolDescriptorV1>;
  readonly knownTools: Map<string, FrontendToolDescriptorV1>;
  readonly activeToolTracker?: TurnActiveToolTracker;
  readonly getProjectPolicy?: () => SpotlightProjectPolicyV1 | undefined;
  readonly callerRoles?: readonly string[];
  readonly durableState?: SpotlightDurableState;
  /** Defaults to `true` (fail-closed server approval verification). */
  readonly enforceServerApprovals: boolean;
  readonly enforceTrustedManifest: boolean;
  readonly hostActionTimeoutMs: number;
  readonly hostActionMaxWaitMs: number;
  hasActiveSubscribers: () => boolean;
  onDispatch: (params: {
    correlationId: string;
    call: HostActionCall;
    dispatch: number;
    isRedispatch: boolean;
    inputDigest: string;
    approvalRequired: boolean;
    approvalReason?: string;
    approvalPending: boolean;
  }) => void;
  onProgress: (call: HostActionCall, summary: string) => void;
  onObservedUiContext: (uiContext: AgentUiContext) => void;
  onResumeRunning: (detail?: string) => void;
}

export class HostActionCoordinator {
  readonly pending = new Map<string, PendingHostAction>();
  private readonly deniedCorrelationIds = new Set<string>();
  private watchdog: NodeJS.Timeout | null = null;

  constructor(private readonly hooks: HostActionCoordinatorHooks) {}

  createBridge(): HostActionBridge {
    return {
      request: (call) =>
        new Promise<HostToolResultRequest>((resolve, reject) => {
          if (
            this.hooks.activeToolTracker &&
            !this.hooks.activeToolTracker.isActive(call.name)
          ) {
            reject(new Error(`TOOL_NOT_ACTIVE: ${call.name}`));
            return;
          }
          const descriptor =
            this.hooks.activeToolTracker?.getActiveDescriptor(call.name) ??
            this.hooks.trustedTools.get(call.name) ??
            this.hooks.knownTools.get(call.name);
          if (!descriptor) {
            reject(new Error(`TOOL_NOT_REGISTERED: ${call.name}`));
            return;
          }
          const decision = this.hooks.policy.evaluate(
            descriptor,
            this.hooks.turnPolicy,
            this.hooks.getProjectPolicy?.(),
            this.hooks.callerRoles,
          );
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
            this.hooks.durableState?.recordToolApprovalPending({
              turnId: this.hooks.runId,
              correlationId,
              toolName: call.name,
              inputDigest,
              reason: approvalReason,
            });
          }
          this.pending.set(correlationId, {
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
          this.startWatchdog();
          this.dispatch(correlationId);
        }),
    };
  }

  dispatch(correlationId: string): void {
    const entry = this.pending.get(correlationId);
    if (!entry) return;
    entry.dispatches += 1;
    this.hooks.onDispatch({
      correlationId,
      call: entry.call,
      dispatch: entry.dispatches,
      isRedispatch: entry.dispatches > 1,
      inputDigest: entry.inputDigest,
      approvalRequired: entry.approvalRequired,
      approvalReason: entry.approvalReason,
      approvalPending: entry.approvalRequired && !entry.approvalGranted,
    });
  }

  redispatchOnReconnect(wasWaitingForHost: boolean): void {
    if (this.pending.size === 0) return;
    if (wasWaitingForHost) {
      this.hooks.onResumeRunning("浏览器已重新连接，正在重发未完成的页面调用。");
    }
    for (const entry of this.pending.values()) {
      if (entry.dispatches === 0) continue;
      // Risky calls still waiting for human approval can safely re-emit their prompt;
      // once approved and executing, non-replayable mutations must never be re-run.
      const waitingApproval = entry.approvalRequired && !entry.approvalGranted;
      if (!entry.replaySafe && !waitingApproval) continue;
      this.dispatch(entry.correlationId);
    }
  }

  abortCallById(callId: string): void {
    for (const [corrId, entry] of this.pending.entries()) {
      if (entry.call.id === callId) {
        this.pending.delete(corrId);
        entry.reject(new Error("Tool call aborted"));
      }
    }
    if (this.pending.size === 0) this.stopWatchdog();
  }

  decideApproval(
    request: SpotlightToolApprovalRequest,
    decidedBy?: string,
  ): DecideHostApprovalResult {
    const entry = this.pending.get(request.correlationId);
    if (!entry) {
      return { ok: false, code: "CLIENT_TOOL_CALL_NOT_FOUND" };
    }
    if (request.approved) {
      if (!request.inputDigest || request.inputDigest !== entry.inputDigest) {
        return { ok: false, code: "APPROVAL_INPUT_DIGEST_MISMATCH" };
      }
    } else if (
      request.inputDigest !== undefined &&
      request.inputDigest !== entry.inputDigest
    ) {
      return { ok: false, code: "APPROVAL_INPUT_DIGEST_MISMATCH" };
    }
    this.hooks.durableState?.decideToolApproval({
      turnId: this.hooks.runId,
      correlationId: request.correlationId,
      approved: request.approved,
      inputDigest: entry.inputDigest,
      decidedBy,
      reason: request.reason,
    });
    if (!request.approved) {
      this.pending.delete(request.correlationId);
      this.rememberDenied(request.correlationId);
      if (this.pending.size === 0) this.stopWatchdog();
      this.hooks.onResumeRunning();
      entry.resolve({
        correlationId: request.correlationId,
        success: false,
        error: request.reason || "Tool execution was denied by user approval.",
        errorCode: "TOOL_APPROVAL_REQUIRED",
      });
      return { ok: true, status: "denied", inputDigest: entry.inputDigest };
    }
    entry.approvalGranted = true;
    // Reset connected execution budget so user thinking time doesn't starve execution.
    entry.connectedMs = 0;
    return { ok: true, status: "approved", inputDigest: entry.inputDigest };
  }

  reportProgress(correlationId: string, summary: string): boolean {
    const entry = this.pending.get(correlationId);
    const trimmed = summary?.trim();
    if (!entry || !trimmed) return false;
    entry.connectedMs = 0;
    this.hooks.onProgress(entry.call, trimmed.slice(0, 500));
    return true;
  }

  complete(result: HostToolResultRequest): CompleteHostActionResult {
    if (this.hooks.activeToolTracker) {
      const idem = this.hooks.activeToolTracker.checkIdempotency(
        result.correlationId,
        result,
      );
      if (idem.status === "duplicate") {
        return {
          ok: true,
          status: "duplicate",
          acceptedRevision: idem.acceptedRevision,
        };
      }
      if (idem.status === "conflict") {
        return {
          ok: false,
          code: "CONFLICTING_DUPLICATE_RESULT",
          message: idem.message,
        };
      }
    }

    const entry = this.pending.get(result.correlationId);
    if (!entry) {
      if (
        this.deniedCorrelationIds.has(result.correlationId) &&
        !result.success
      ) {
        return { ok: true, status: "already_denied" };
      }
      return { ok: false, code: "CLIENT_TOOL_CALL_NOT_FOUND" };
    }

    if (
      this.hooks.enforceServerApprovals &&
      entry.approvalRequired &&
      !entry.approvalGranted
    ) {
      return { ok: false, code: "TOOL_APPROVAL_REQUIRED" };
    }

    let resolvedActiveTools: FrontendToolDescriptorV1[] | undefined;
    let acceptedRevision: number | undefined;

    if (this.hooks.activeToolTracker && result.activeToolDelta) {
      const applied = this.hooks.activeToolTracker.applyDelta(
        result.activeToolDelta,
        this.hooks.enforceTrustedManifest,
      );
      if (!applied.ok) {
        return {
          ok: false,
          code: applied.code,
          message: applied.message,
          currentRevision: applied.currentRevision,
        };
      }
      acceptedRevision = applied.acceptedRevision;
      resolvedActiveTools = applied.activeDescriptors;
      // Atomically replace knownTools so removed tools immediately disappear!
      this.hooks.knownTools.clear();
      for (const tool of resolvedActiveTools) {
        this.hooks.knownTools.set(tool.name, tool);
      }
    } else if (this.hooks.activeToolTracker && Array.isArray(result.activeToolNames)) {
      const applied = this.hooks.activeToolTracker.replaceSnapshot({
        scopeId: result.scopeId,
        baseRevision: this.hooks.activeToolTracker.currentRevision,
        revision:
          typeof result.activeToolRevision === "number"
            ? result.activeToolRevision
            : this.hooks.activeToolTracker.currentRevision + 1,
        activeToolNames: result.activeToolNames,
        enforceTrustedManifest: this.hooks.enforceTrustedManifest,
      });
      if (!applied.ok) {
        return {
          ok: false,
          code: applied.code,
          message: applied.message,
          currentRevision: applied.currentRevision,
        };
      }
      acceptedRevision = applied.acceptedRevision;
      resolvedActiveTools = applied.activeDescriptors;
      this.hooks.knownTools.clear();
      for (const tool of resolvedActiveTools) {
        this.hooks.knownTools.set(tool.name, tool);
      }
    } else if (Array.isArray(result.activeTools)) {
      resolvedActiveTools = resolveTrustedActiveTools({
        trustedTools: this.hooks.trustedTools,
        activeTools: result.activeTools,
        enforceTrustedManifest: this.hooks.enforceTrustedManifest,
      });
      // Replace knownTools cleanly so unmounted tools do not linger!
      this.hooks.knownTools.clear();
      for (const tool of resolvedActiveTools) {
        this.hooks.knownTools.set(tool.name, tool);
      }
      if (this.hooks.activeToolTracker) {
        const applied = this.hooks.activeToolTracker.replaceSnapshot({
          scopeId: result.scopeId,
          baseRevision: this.hooks.activeToolTracker.currentRevision,
          revision: this.hooks.activeToolTracker.currentRevision + 1,
          activeToolNames: resolvedActiveTools.map((t) => t.name),
          enforceTrustedManifest: false,
        });
        if (applied.ok) acceptedRevision = applied.acceptedRevision;
      }
    }

    if (this.hooks.activeToolTracker) {
      acceptedRevision = this.hooks.activeToolTracker.recordCompleted(
        result.correlationId,
        result,
      );
    }

    this.pending.delete(result.correlationId);
    if (this.pending.size === 0) this.stopWatchdog();

    const sanitizedResult: HostToolResultRequest = {
      ...result,
      ...(resolvedActiveTools ? { activeTools: resolvedActiveTools } : {}),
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

    if (sanitizedResult.uiContext) {
      this.hooks.onObservedUiContext(sanitizedResult.uiContext);
    }
    this.hooks.onResumeRunning();
    entry.resolve(sanitizedResult);
    return { ok: true, status: "completed", acceptedRevision };
  }

  cancelAll(reason = "Run cancelled"): void {
    this.stopWatchdog();
    for (const entry of this.pending.values()) {
      entry.reject(new Error(reason));
    }
    this.pending.clear();
  }

  stopWatchdog(): void {
    if (!this.watchdog) return;
    clearInterval(this.watchdog);
    this.watchdog = null;
  }

  private rememberDenied(correlationId: string): void {
    if (this.deniedCorrelationIds.size >= MAX_REMEMBERED_DENIED_IDS) {
      const oldest = this.deniedCorrelationIds.values().next().value;
      if (oldest) this.deniedCorrelationIds.delete(oldest);
    }
    this.deniedCorrelationIds.add(correlationId);
  }

  private startWatchdog(): void {
    if (this.watchdog) return;
    const connectedBudget = this.hooks.hostActionTimeoutMs;
    const totalBudget = this.hooks.hostActionMaxWaitMs;
    const timer = setInterval(() => {
      if (this.pending.size === 0) {
        this.stopWatchdog();
        return;
      }
      const attached = this.hooks.hasActiveSubscribers();
      const now = Date.now();
      for (const entry of [...this.pending.values()]) {
        // Only charge connected execution timeout AFTER human approval is granted!
        const waitingForHumanApproval =
          entry.approvalRequired && !entry.approvalGranted;
        if (attached && !waitingForHumanApproval) {
          entry.connectedMs += HOST_WATCHDOG_TICK_MS;
        }
        const failure =
          !waitingForHumanApproval &&
          attached &&
          entry.connectedMs >= connectedBudget
            ? `Client tool timed out: ${entry.call.name}`
            : now - entry.startedAt >= totalBudget
              ? waitingForHumanApproval
                ? `Tool approval timed out: ${entry.call.name}`
                : `Browser never came back for: ${entry.call.name}`
              : null;
        if (!failure) continue;
        this.pending.delete(entry.correlationId);
        entry.reject(new Error(failure));
      }
      if (this.pending.size === 0) this.stopWatchdog();
    }, HOST_WATCHDOG_TICK_MS);
    timer.unref();
    this.watchdog = timer;
  }
}
