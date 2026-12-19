import { createHash } from "node:crypto";
import type {
  FrontendToolDescriptorV1,
  HostToolResultRequest,
  SpotlightActiveToolDeltaV1,
  SpotlightActiveToolUpdateV1,
} from "@inupedia/spotlight-protocol";

export interface AppliedActiveToolResult {
  ok: true;
  acceptedRevision: number;
  activeDescriptors: FrontendToolDescriptorV1[];
}

export interface StaleActiveToolError {
  ok: false;
  code: "ACTIVE_SET_STALE" | "UNTRUSTED_TOOL_UPDATE" | "SCOPE_MISMATCH";
  message: string;
  currentRevision: number;
}

export type ActiveToolMutationResult =
  | AppliedActiveToolResult
  | StaleActiveToolError;

export interface IdempotentResultRecord {
  resultDigest: string;
  acceptedRevision: number;
}

function stableDigest(value: unknown): string {
  const stringify = (v: unknown): string => {
    if (Array.isArray(v)) return `[${v.map(stringify).join(",")}]`;
    if (v && typeof v === "object") {
      const rec = v as Record<string, unknown>;
      return `{${Object.keys(rec)
        .filter((k) => rec[k] !== undefined)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${stringify(rec[k])}`)
        .join(",")}}`;
    }
    return JSON.stringify(v);
  };
  return createHash("sha256").update(stringify(value)).digest("hex");
}

function applyTemplateUpdate(
  base: FrontendToolDescriptorV1,
  update: SpotlightActiveToolUpdateV1,
): FrontendToolDescriptorV1 {
  // Clients may ONLY update allowed description or top-level property enums within an already trusted tool.
  // Risk level, tier, sideEffect, replayPolicy, and requiresConfirmation are strictly immutable!
  let nextInputSchema = base.inputSchema;
  if (
    update.inputSchemaEnumUpdates &&
    base.inputSchema &&
    typeof base.inputSchema === "object" &&
    "properties" in base.inputSchema &&
    base.inputSchema.properties &&
    typeof base.inputSchema.properties === "object"
  ) {
    const clonedProps: Record<string, unknown> = {
      ...(base.inputSchema.properties as Record<string, unknown>),
    };
    for (const [propName, enumVals] of Object.entries(
      update.inputSchemaEnumUpdates,
    )) {
      const existingProp = clonedProps[propName];
      if (existingProp && typeof existingProp === "object") {
        clonedProps[propName] = {
          ...(existingProp as Record<string, unknown>),
          enum: [...enumVals],
        };
      }
    }
    nextInputSchema = {
      ...base.inputSchema,
      properties: clonedProps,
    };
  }
  return {
    ...base,
    ...(update.description ? { description: update.description } : {}),
    inputSchema: nextInputSchema,
  };
}

/**
 * Per-turn authoritative active-tool & revision tracker (T16).
 * Strictly separates:
 * - `trustedCatalog` (descriptors allowed by manifest — never grants active execution authority by itself)
 * - `dispatchableTools` (currently active tools on the browser; empty set denies ALL browser dispatches!)
 */
export class TurnActiveToolTracker {
  private readonly scopeId: string;
  private revision: number;
  private readonly trustedCatalog: Map<string, FrontendToolDescriptorV1>;
  private readonly dispatchableTools = new Map<
    string,
    FrontendToolDescriptorV1
  >();
  private readonly completedCorrelations = new Map<
    string,
    IdempotentResultRecord
  >();

  constructor(options: {
    scopeId?: string;
    initialRevision?: number;
    trustedCatalog: ReadonlyMap<string, FrontendToolDescriptorV1>;
    initialActiveNames?: readonly string[];
    initialActiveDescriptors?: readonly FrontendToolDescriptorV1[];
    initialUpdates?: readonly SpotlightActiveToolUpdateV1[];
    enforceTrustedManifest: boolean;
  }) {
    this.scopeId = options.scopeId ?? "default";
    this.revision = options.initialRevision ?? 0;
    this.trustedCatalog = new Map(options.trustedCatalog);

    if (options.initialActiveNames !== undefined) {
      // Explicit snapshot (including explicit `[]` meaning zero active tools!)
      for (const name of options.initialActiveNames) {
        const base = this.trustedCatalog.get(name);
        if (!base) {
          if (options.enforceTrustedManifest) {
            throw new Error(`UNTRUSTED_ACTIVE_TOOL: ${name}`);
          }
          continue;
        }
        this.dispatchableTools.set(name, base);
      }
    } else if (options.initialActiveDescriptors !== undefined) {
      for (const desc of options.initialActiveDescriptors) {
        const trusted = this.trustedCatalog.get(desc.name);
        if (trusted) {
          this.dispatchableTools.set(desc.name, trusted);
        } else if (!options.enforceTrustedManifest) {
          this.trustedCatalog.set(desc.name, desc);
          this.dispatchableTools.set(desc.name, desc);
        }
      }
    } else {
      // Legacy 1.1.1 fallback when neither activeToolNames nor activeTools was supplied
      for (const [name, desc] of this.trustedCatalog.entries()) {
        this.dispatchableTools.set(name, desc);
      }
    }

    if (options.initialUpdates) {
      for (const upd of options.initialUpdates) {
        const existing = this.dispatchableTools.get(upd.name);
        if (existing) {
          this.dispatchableTools.set(
            upd.name,
            applyTemplateUpdate(existing, upd),
          );
        }
      }
    }
  }

  get currentRevision(): number {
    return this.revision;
  }

  get currentScopeId(): string {
    return this.scopeId;
  }

  isActive(toolName: string): boolean {
    return this.dispatchableTools.has(toolName);
  }

  getActiveDescriptor(toolName: string): FrontendToolDescriptorV1 | undefined {
    return this.dispatchableTools.get(toolName);
  }

  listActiveDescriptors(): FrontendToolDescriptorV1[] {
    return [...this.dispatchableTools.values()];
  }

  listActiveNames(): string[] {
    return [...this.dispatchableTools.keys()].sort();
  }

  checkIdempotency(
    correlationId: string,
    result: HostToolResultRequest,
  ):
    | { status: "new" }
    | { status: "duplicate"; acceptedRevision: number }
    | { status: "conflict"; message: string } {
    const existing = this.completedCorrelations.get(correlationId);
    if (!existing) return { status: "new" };
    const digest = stableDigest({
      success: result.success,
      output: result.output,
      error: result.error,
      errorCode: result.errorCode,
    });
    if (digest === existing.resultDigest) {
      return { status: "duplicate", acceptedRevision: existing.acceptedRevision };
    }
    return {
      status: "conflict",
      message: `Conflicting duplicate tool result submitted for correlationId "${correlationId}".`,
    };
  }

  recordCompleted(
    correlationId: string,
    result: HostToolResultRequest,
  ): number {
    const digest = stableDigest({
      success: result.success,
      output: result.output,
      error: result.error,
      errorCode: result.errorCode,
    });
    this.completedCorrelations.set(correlationId, {
      resultDigest: digest,
      acceptedRevision: this.revision,
    });
    return this.revision;
  }

  applyDelta(
    delta: SpotlightActiveToolDeltaV1,
    enforceTrustedManifest: boolean,
  ): ActiveToolMutationResult {
    if (delta.scopeId && this.scopeId !== "default" && delta.scopeId !== this.scopeId) {
      return {
        ok: false,
        code: "SCOPE_MISMATCH",
        message: `Expected scopeId "${this.scopeId}" but got "${delta.scopeId}".`,
        currentRevision: this.revision,
      };
    }
    if (delta.baseRevision !== this.revision) {
      return {
        ok: false,
        code: "ACTIVE_SET_STALE",
        message: `Expected baseRevision ${this.revision} but received ${delta.baseRevision}.`,
        currentRevision: this.revision,
      };
    }
    const nextMap = new Map(this.dispatchableTools);
    for (const removed of delta.remove ?? []) {
      nextMap.delete(removed);
    }
    for (const added of delta.add ?? []) {
      const trusted = this.trustedCatalog.get(added);
      if (!trusted) {
        if (enforceTrustedManifest) {
          return {
            ok: false,
            code: "UNTRUSTED_TOOL_UPDATE",
            message: `Cannot activate untrusted tool "${added}" via delta.`,
            currentRevision: this.revision,
          };
        }
        continue;
      }
      nextMap.set(added, trusted);
    }
    for (const upd of delta.updates ?? []) {
      const base = nextMap.get(upd.name) ?? this.trustedCatalog.get(upd.name);
      if (!base) {
        if (enforceTrustedManifest) {
          return {
            ok: false,
            code: "UNTRUSTED_TOOL_UPDATE",
            message: `Cannot update untrusted tool "${upd.name}".`,
            currentRevision: this.revision,
          };
        }
        continue;
      }
      nextMap.set(upd.name, applyTemplateUpdate(base, upd));
    }

    // Atomic commit
    this.dispatchableTools.clear();
    for (const [k, v] of nextMap.entries()) {
      this.dispatchableTools.set(k, v);
    }
    this.revision =
      typeof delta.revision === "number" && delta.revision > this.revision
        ? delta.revision
        : this.revision + 1;
    return {
      ok: true,
      acceptedRevision: this.revision,
      activeDescriptors: this.listActiveDescriptors(),
    };
  }

  replaceSnapshot(options: {
    scopeId?: string;
    baseRevision: number;
    revision: number;
    activeToolNames: readonly string[];
    updates?: readonly SpotlightActiveToolUpdateV1[];
    enforceTrustedManifest: boolean;
  }): ActiveToolMutationResult {
    if (
      options.scopeId &&
      this.scopeId !== "default" &&
      options.scopeId !== this.scopeId
    ) {
      return {
        ok: false,
        code: "SCOPE_MISMATCH",
        message: `Expected scopeId "${this.scopeId}" but got "${options.scopeId}".`,
        currentRevision: this.revision,
      };
    }
    if (options.baseRevision !== this.revision) {
      return {
        ok: false,
        code: "ACTIVE_SET_STALE",
        message: `Expected baseRevision ${this.revision} but received ${options.baseRevision}.`,
        currentRevision: this.revision,
      };
    }
    const nextMap = new Map<string, FrontendToolDescriptorV1>();
    for (const name of options.activeToolNames) {
      const trusted = this.trustedCatalog.get(name);
      if (!trusted) {
        if (options.enforceTrustedManifest) {
          return {
            ok: false,
            code: "UNTRUSTED_TOOL_UPDATE",
            message: `Cannot resync untrusted tool "${name}".`,
            currentRevision: this.revision,
          };
        }
        continue;
      }
      nextMap.set(name, trusted);
    }
    for (const upd of options.updates ?? []) {
      const existing = nextMap.get(upd.name);
      if (existing) {
        nextMap.set(upd.name, applyTemplateUpdate(existing, upd));
      }
    }

    this.dispatchableTools.clear();
    for (const [k, v] of nextMap.entries()) {
      this.dispatchableTools.set(k, v);
    }
    this.revision =
      options.revision > this.revision ? options.revision : this.revision + 1;
    return {
      ok: true,
      acceptedRevision: this.revision,
      activeDescriptors: this.listActiveDescriptors(),
    };
  }
}
