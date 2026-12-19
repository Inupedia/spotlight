import type {
  AgentUiContext,
  FrontendToolDescriptorV1,
  FrontendToolManifestV1,
  SpotlightSkill,
} from "@inupedia/spotlight-protocol";
import {
  CLIENT_TOOL_META,
  createClientToolManifest,
  getClientToolDescriptor,
  type ClientTool,
  type ClientToolEffectOptions,
} from "../clientTool.js";
import {
  getAutoDiscoveredTools,
  normalizeActionEntries,
  type SpotlightActionEntry,
} from "../expose.js";

export interface SpotlightReadySubscribable {
  get: () => boolean;
  subscribe: (listener: () => void) => () => void;
}

export type SpotlightReadySource =
  | boolean
  | Promise<boolean>
  | (() => boolean | Promise<boolean>)
  | SpotlightReadySubscribable;

export interface SpotlightReadyBarrier {
  id: string;
  label?: string;
  timeoutMs?: number;
  /** Optional owning group enabled check; when false the barrier is treated as unmounted/inactive. */
  enabled?: () => boolean;
  check: () => boolean | Promise<boolean>;
  subscribe?: (listener: () => void) => () => void;
}

export interface SpotlightWaitForReadyOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
}

export interface SpotlightWaitForReadyResult {
  ready: boolean;
  status: "ready" | "not_ready";
  timedOut: string[];
  elapsedMs: number;
}

export interface SpotlightActionGroupOptions {
  /** Group-level visibility & permission predicate. When false, tools, context, and ready signals are hidden/disabled. */
  enabled?: () => boolean;
  /** Named JSON context projections for this group. */
  context?: Record<string, () => unknown>;
  /** Ready signals provided by this group (boolean, Promise, subscribable, or check function). */
  ready?: Record<string, SpotlightReadySource>;
  /** Pre-execution readiness requirement(s) for all tools in this group. */
  requiresReady?: string | string[];
  /** Post-execution effect wait declarations keyed by tool name in this group. */
  effects?: Record<string, ClientToolEffectOptions>;
}

export interface SpotlightToolAvailabilityDiagnostic {
  name: string;
  available: boolean;
  reason:
    | "active"
    | "unregistered"
    | "disabled"
    | "not_ready"
    | "when_false";
  missingReadyConditions?: string[];
}

export interface CreateSpotlightScopeOptions {
  id?: string;
  /**
   * Whether static compile-time `@spotlight` global tools are inherited by this scope.
   * Defaults to `true` for 1.1.1 compatibility; set `false` for isolated multi-app instances.
   */
  includeGlobalAutoDiscovered?: boolean;
  /** Framework-specific UI flush hook (e.g. Vue `nextTick`, React commit flush, or microtask). */
  flush?: () => void | Promise<void>;
}

interface ToolRegistrationRecord {
  regId: number;
  tool: ClientTool<any, any>;
  enabled?: () => boolean;
  requiresReady: string[];
  effects?: ClientToolEffectOptions;
}

interface ContextSliceRecord {
  regId: number;
  getter: () => unknown;
  enabled?: () => boolean;
}

interface CachedManifestEntry {
  cacheKey: string;
  manifest: FrontendToolManifestV1;
}

export interface SpotlightScope {
  readonly id: string;
  readonly includeGlobalAutoDiscovered: boolean;
  /** Monotonic counter incremented whenever tools or skills are registered/unregistered. */
  readonly catalogRevision: number;
  readonly dynamicTools: Map<string, ClientTool<any, any>>;
  readonly dynamicSkills: Map<string, SpotlightSkill>;
  readonly contextSlices: Map<string, () => unknown>;
  readonly readyBarriers: Map<string, SpotlightReadyBarrier>;
  readonly toolBarrierRequirements: Map<string, string[]>;
  readonly toolEffects: Map<string, ClientToolEffectOptions>;
  lastReadiness: SpotlightWaitForReadyResult;
  runtime: Record<string, unknown>;
  flush(): Promise<void>;
  onToolsChanged(listener: () => void): () => void;
  notifyToolsChanged(): void;
  registerTools(
    tools: readonly ClientTool[],
    options?: {
      requiresReady?: string | string[];
      enabled?: () => boolean;
      effects?: Record<string, ClientToolEffectOptions>;
    },
  ): () => void;
  /** Unified action-group registration matching Vue/React `useSpotlight` and Vanilla `spotlight.register`. */
  registerActionGroup(
    actions: Record<string, SpotlightActionEntry> | readonly ClientTool[],
    options?: SpotlightActionGroupOptions,
  ): () => void;
  isBarrierReadySync(labelOrId: string): boolean;
  /** Wait ONLY for specific named ready conditions (used for `requiresReady` and `effects.waitFor`). */
  waitForConditions(
    conditionNames: readonly string[],
    options?: SpotlightWaitForReadyOptions,
  ): Promise<SpotlightWaitForReadyResult>;
  /** Legacy compatibility helper: waits for all currently active barriers on this scope. */
  waitForReady(
    options?: SpotlightWaitForReadyOptions,
  ): Promise<SpotlightWaitForReadyResult>;
  registerSkills(skills: readonly SpotlightSkill[]): () => void;
  registerContextSlice(
    key: string,
    getter: () => unknown,
    options?: { enabled?: () => boolean },
  ): () => void;
  registerReadyBarrier(
    barrier: Omit<SpotlightReadyBarrier, "id"> & { id?: string },
  ): () => void;
  registerReadySource(
    name: string,
    source: SpotlightReadySource,
    options?: { timeoutMs?: number; enabled?: () => boolean },
  ): () => void;
  composeEffectiveUiContext(
    baseGetter?: () => AgentUiContext | undefined,
  ): AgentUiContext;
  collectAllActiveTools(
    configuredTools: readonly ClientTool[],
  ): ClientTool<any, any>[];
  collectActiveToolDescriptors(
    configuredTools: readonly ClientTool[],
    uiContext?: Record<string, unknown>,
  ): FrontendToolDescriptorV1[];
  /** Lookup an executable tool only if currently visible/enabled/ready in this scope. */
  resolveExecutableTool(
    name: string,
    configuredTools: readonly ClientTool[],
    uiContext?: Record<string, unknown>,
  ): {
    tool: ClientTool<any, any> | null;
    diagnostic: SpotlightToolAvailabilityDiagnostic;
    effects?: ClientToolEffectOptions;
    requiresReady: string[];
  };
  diagnoseToolAvailability(
    name: string,
    configuredTools: readonly ClientTool[],
    uiContext?: Record<string, unknown>,
  ): SpotlightToolAvailabilityDiagnostic;
  /** Build or reuse a cached manifest keyed by projectId, frontendBuildId, and catalogRevision. */
  getOrCreateManifest(options: {
    projectId: string;
    frontendBuildId: string;
    configuredTools: readonly ClientTool[];
  }): Promise<FrontendToolManifestV1>;
  reset(): void;
}

let scopeSeq = 0;
let barrierSeq = 0;
let registrationSeq = 0;

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface WaitForConditionOptions {
  /** Maximum milliseconds to wait before timing out. Defaults to 8000ms. */
  timeoutMs?: number;
  /** Polling interval in milliseconds. Defaults to 100ms. */
  pollIntervalMs?: number;
  /** Optional abort signal to cancel waiting early. */
  signal?: AbortSignal;
  /** Optional delay (ms) before emitting `onProgress` once. Defaults to 500ms. */
  progressAfterMs?: number;
  /** Optional progress callback invoked at most once while waiting. */
  onProgress?: () => void;
  /** Human-readable error message thrown when `timeoutMs` expires. */
  timeoutMessage?: string;
}

/**
 * Shared abort-safe readiness waiter for asynchronous UI / GIS / 3D engines.
 * Replaces hand-rolled `while (Date.now() - start < timeout)` polling loops.
 * Resolves with the first truthy value returned by `check()`.
 */
export async function waitForCondition<T>(
  check: () => T | null | undefined | false,
  options: WaitForConditionOptions = {},
): Promise<NonNullable<T>> {
  const timeoutMs = options.timeoutMs ?? 8_000;
  const pollIntervalMs = Math.max(15, options.pollIntervalMs ?? 100);
  const progressAfterMs = options.progressAfterMs ?? 500;
  const startedAt = Date.now();
  let notified = false;

  while (!options.signal?.aborted) {
    const value = check();
    if (value) {
      return value as NonNullable<T>;
    }
    const elapsed = Date.now() - startedAt;
    if (elapsed >= timeoutMs) break;
    if (!notified && options.onProgress && elapsed >= progressAfterMs) {
      notified = true;
      options.onProgress();
    }
    const remaining = timeoutMs - elapsed;
    await sleepWithAbort(Math.min(pollIntervalMs, Math.max(1, remaining)), options.signal);
  }

  if (options.signal?.aborted) {
    throw new Error(options.timeoutMessage ?? "等待条件已取消");
  }
  throw new Error(options.timeoutMessage ?? `等待条件超时（${timeoutMs}ms）`);
}

function normalizeReadyList(value?: string | string[]): string[] {
  if (!value) return [];
  const raw = Array.isArray(value) ? value : [value];
  return Array.from(new Set(raw.map((s) => s.trim()).filter(Boolean)));
}

function isSubscribable(
  source: SpotlightReadySource,
): source is SpotlightReadySubscribable {
  return (
    Boolean(source) &&
    typeof source === "object" &&
    "get" in source &&
    typeof source.get === "function" &&
    "subscribe" in source &&
    typeof source.subscribe === "function"
  );
}

function convertReadySourceToBarrier(
  name: string,
  source: SpotlightReadySource,
  options?: { timeoutMs?: number; enabled?: () => boolean },
): Omit<SpotlightReadyBarrier, "id"> {
  if (typeof source === "boolean") {
    return {
      label: name,
      timeoutMs: options?.timeoutMs,
      enabled: options?.enabled,
      check: () => source,
    };
  }
  if (source instanceof Promise) {
    let settled = false;
    let resolvedValue = false;
    const listeners = new Set<() => void>();
    void source
      .then((val) => {
        settled = true;
        resolvedValue = Boolean(val);
      })
      .catch(() => {
        settled = true;
        resolvedValue = false;
      })
      .finally(() => {
        for (const l of listeners) l();
        listeners.clear();
      });
    return {
      label: name,
      timeoutMs: options?.timeoutMs,
      enabled: options?.enabled,
      check: () => (settled ? resolvedValue : false),
      subscribe: (listener) => {
        if (settled) {
          queueMicrotask(listener);
          return () => {};
        }
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
  }
  if (isSubscribable(source)) {
    return {
      label: name,
      timeoutMs: options?.timeoutMs,
      enabled: options?.enabled,
      check: () => Boolean(source.get()),
      subscribe: source.subscribe,
    };
  }
  return {
    label: name,
    timeoutMs: options?.timeoutMs,
    enabled: options?.enabled,
    check: source,
  };
}

async function waitSingleBarrier(
  barrier: SpotlightReadyBarrier,
  defaultTimeoutMs: number,
  pollIntervalMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const budgetMs = Math.max(20, barrier.timeoutMs ?? defaultTimeoutMs);
  const deadline = Date.now() + budgetMs;

  const evalOnce = async (): Promise<boolean> => {
    if (barrier.enabled && !safeCallBoolean(barrier.enabled, false)) {
      return false;
    }
    try {
      const outcome = barrier.check();
      if (outcome instanceof Promise) {
        const remaining = Math.max(10, deadline - Date.now());
        return await Promise.race([
          outcome.then(Boolean).catch(() => false),
          sleepWithAbort(remaining, signal).then(() => false),
        ]);
      }
      return Boolean(outcome);
    } catch {
      return false;
    }
  };

  if (await evalOnce()) return true;

  // Prefer event-driven subscription when the barrier exposes `subscribe`
  if (barrier.subscribe && !signal?.aborted) {
    return new Promise<boolean>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let unsub: (() => void) | null = null;

      const finish = (value: boolean) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        unsub?.();
        resolve(value);
      };

      const onAbort = () => finish(false);
      signal?.addEventListener("abort", onAbort, { once: true });

      const remaining = Math.max(10, deadline - Date.now());
      timer = setTimeout(() => finish(false), remaining);

      unsub = barrier.subscribe!(() => {
        void evalOnce().then((ok) => {
          if (ok) finish(true);
        });
      });

      // Re-check immediately after subscribing to close race windows
      void evalOnce().then((ok) => {
        if (ok) finish(true);
      });
    });
  }

  while (!signal?.aborted) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await sleepWithAbort(Math.min(pollIntervalMs, remaining), signal);
    if (signal?.aborted) return false;
    if (await evalOnce()) return true;
  }
  return false;
}

function safeCallBoolean(fn: (() => boolean) | undefined, fallback: boolean): boolean {
  if (!fn) return fallback;
  try {
    return Boolean(fn());
  } catch {
    return false;
  }
}

export function createSpotlightScope(
  options: CreateSpotlightScopeOptions = {},
): SpotlightScope {
  scopeSeq += 1;
  const id = options.id?.trim() || `spotlight-scope-${scopeSeq}`;
  const includeGlobalAutoDiscovered =
    options.includeGlobalAutoDiscovered !== false;
  const flushFn =
    options.flush ??
    (() => new Promise<void>((resolve) => queueMicrotask(resolve)));

  let catalogRevision = 0;
  let cachedManifest: CachedManifestEntry | null = null;

  const dynamicTools = new Map<string, ClientTool<any, any>>();
  const toolRecords = new Map<string, ToolRegistrationRecord[]>();
  const dynamicSkills = new Map<string, SpotlightSkill>();
  const contextSlices = new Map<string, () => unknown>();
  const contextRecords = new Map<string, ContextSliceRecord[]>();
  const readyBarriers = new Map<string, SpotlightReadyBarrier>();
  const toolBarrierRequirements = new Map<string, string[]>();
  const toolEffects = new Map<string, ClientToolEffectOptions>();
  const toolMutationListeners = new Set<() => void>();

  const syncToolMapsForName = (name: string) => {
    const stack = toolRecords.get(name);
    const active = stack && stack.length > 0 ? stack[stack.length - 1]! : null;
    if (!active) {
      dynamicTools.delete(name);
      toolBarrierRequirements.delete(name);
      toolEffects.delete(name);
      return;
    }
    dynamicTools.set(name, active.tool);
    if (active.requiresReady.length > 0) {
      toolBarrierRequirements.set(name, active.requiresReady);
    } else {
      toolBarrierRequirements.delete(name);
    }
    if (active.effects) {
      toolEffects.set(name, active.effects);
    } else {
      toolEffects.delete(name);
    }
  };

  const syncContextMapForKey = (key: string) => {
    const stack = contextRecords.get(key);
    const active = stack && stack.length > 0 ? stack[stack.length - 1]! : null;
    if (!active) {
      contextSlices.delete(key);
      return;
    }
    contextSlices.set(key, active.getter);
  };

  const bumpCatalogRevision = () => {
    catalogRevision += 1;
    cachedManifest = null;
  };

  const notifyToolsChanged = () => {
    bumpCatalogRevision();
    for (const listener of toolMutationListeners) {
      listener();
    }
  };

  const findActiveBarriers = (labelOrId: string): SpotlightReadyBarrier[] => {
    const target = labelOrId.trim();
    if (!target) return [];
    const matches: SpotlightReadyBarrier[] = [];
    for (const barrier of readyBarriers.values()) {
      if (barrier.label === target || barrier.id === target) {
        if (!barrier.enabled || safeCallBoolean(barrier.enabled, false)) {
          matches.push(barrier);
        }
      }
    }
    if (
      matches.length === 0 &&
      includeGlobalAutoDiscovered &&
      defaultScopeRef &&
      defaultScopeRef !== scope
    ) {
      for (const barrier of defaultScopeRef.readyBarriers.values()) {
        if (barrier.label === target || barrier.id === target) {
          if (!barrier.enabled || safeCallBoolean(barrier.enabled, false)) {
            matches.push(barrier);
          }
        }
      }
    }
    return matches;
  };

  const scope: SpotlightScope = {
    id,
    includeGlobalAutoDiscovered,
    get catalogRevision() {
      return catalogRevision;
    },
    dynamicTools,
    dynamicSkills,
    contextSlices,
    readyBarriers,
    toolBarrierRequirements,
    toolEffects,
    lastReadiness: { ready: true, status: "ready", timedOut: [], elapsedMs: 0 },
    runtime: {},
    async flush() {
      await flushFn();
    },
    onToolsChanged(listener) {
      toolMutationListeners.add(listener);
      const unsubDefault =
        includeGlobalAutoDiscovered &&
        typeof defaultScopeRef !== "undefined" &&
        defaultScopeRef &&
        defaultScopeRef !== scope
          ? defaultScopeRef.onToolsChanged(listener)
          : null;
      return () => {
        toolMutationListeners.delete(listener);
        unsubDefault?.();
      };
    },
    notifyToolsChanged,
    registerTools(tools, regOptions) {
      const regId = ++registrationSeq;
      const registeredNames: string[] = [];
      const groupReqList = normalizeReadyList(regOptions?.requiresReady);

      for (const tool of tools) {
        const desc = getClientToolDescriptor(tool);
        const meta = tool[CLIENT_TOOL_META];
        const mergedReqs = Array.from(
          new Set([
            ...normalizeReadyList(meta.requiresReady),
            ...groupReqList,
          ]),
        );
        const effects = regOptions?.effects?.[desc.name] ?? meta.effects;
        const record: ToolRegistrationRecord = {
          regId,
          tool: tool as ClientTool<any, any>,
          enabled: regOptions?.enabled,
          requiresReady: mergedReqs,
          effects,
        };
        const stack = toolRecords.get(desc.name) ?? [];
        stack.push(record);
        toolRecords.set(desc.name, stack);
        syncToolMapsForName(desc.name);
        registeredNames.push(desc.name);
      }

      if (registeredNames.length > 0) {
        notifyToolsChanged();
      }

      return () => {
        let mutated = false;
        for (const name of registeredNames) {
          const stack = toolRecords.get(name);
          if (!stack) continue;
          const next = stack.filter((rec) => rec.regId !== regId);
          if (next.length !== stack.length) {
            mutated = true;
            if (next.length === 0) {
              toolRecords.delete(name);
            } else {
              toolRecords.set(name, next);
            }
            syncToolMapsForName(name);
          }
        }
        if (mutated) {
          notifyToolsChanged();
        }
      };
    },
    registerActionGroup(actions, groupOptions = {}) {
      const normalizedTools = normalizeActionEntries(actions);
      const toolNames = new Set(
        normalizedTools.map((tool) => getClientToolDescriptor(tool).name),
      );
      if (groupOptions.effects) {
        for (const effectToolName of Object.keys(groupOptions.effects)) {
          if (!toolNames.has(effectToolName)) {
            throw new Error(
              `Spotlight effects key "${effectToolName}" does not match any tool in this registration group (${[...toolNames].join(", ") || "empty"}).`,
            );
          }
        }
      }

      const disposers: Array<() => void> = [];
      if (normalizedTools.length > 0) {
        disposers.push(
          scope.registerTools(normalizedTools, {
            enabled: groupOptions.enabled,
            requiresReady: groupOptions.requiresReady,
            effects: groupOptions.effects,
          }),
        );
      }
      if (groupOptions.context) {
        for (const [key, getter] of Object.entries(groupOptions.context)) {
          disposers.push(
            scope.registerContextSlice(key, getter, {
              enabled: groupOptions.enabled,
            }),
          );
        }
      }
      if (groupOptions.ready) {
        for (const [readyName, readySource] of Object.entries(
          groupOptions.ready,
        )) {
          disposers.push(
            scope.registerReadySource(readyName, readySource, {
              enabled: groupOptions.enabled,
            }),
          );
        }
      }

      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        for (const dispose of disposers.reverse()) {
          dispose();
        }
      };
    },
    isBarrierReadySync(labelOrId) {
      const target = labelOrId.trim();
      if (!target) return true;
      const matches = findActiveBarriers(target);
      // 1.2 contract: unregistered ready condition MUST NOT be treated as ready!
      if (matches.length === 0) return false;
      for (const barrier of matches) {
        try {
          const out = barrier.check();
          // Pending Promise is NOT ready synchronously
          if (out instanceof Promise) return false;
          if (!Boolean(out)) return false;
        } catch {
          return false;
        }
      }
      return true;
    },
    registerSkills(skills) {
      const names: string[] = [];
      for (const skill of skills) {
        dynamicSkills.set(skill.name, skill);
        names.push(skill.name);
      }
      if (names.length > 0) {
        bumpCatalogRevision();
      }
      return () => {
        let mutated = false;
        for (const name of names) {
          if (dynamicSkills.delete(name)) {
            mutated = true;
          }
        }
        if (mutated) {
          bumpCatalogRevision();
        }
      };
    },
    registerContextSlice(key, getter, sliceOptions) {
      const trimmed = key.trim();
      if (!trimmed) return () => {};
      const regId = ++registrationSeq;
      const stack = contextRecords.get(trimmed) ?? [];
      stack.push({ regId, getter, enabled: sliceOptions?.enabled });
      contextRecords.set(trimmed, stack);
      syncContextMapForKey(trimmed);
      return () => {
        const currentStack = contextRecords.get(trimmed);
        if (!currentStack) return;
        const next = currentStack.filter((rec) => rec.regId !== regId);
        if (next.length === 0) {
          contextRecords.delete(trimmed);
        } else {
          contextRecords.set(trimmed, next);
        }
        syncContextMapForKey(trimmed);
      };
    },
    registerReadyBarrier(barrier) {
      barrierSeq += 1;
      const barrierId = barrier.id?.trim() || `ready-${barrierSeq}`;
      const entry: SpotlightReadyBarrier = {
        ...barrier,
        id: barrierId,
      };
      readyBarriers.set(barrierId, entry);
      return () => {
        if (readyBarriers.get(barrierId) === entry) {
          readyBarriers.delete(barrierId);
        }
      };
    },
    registerReadySource(name, source, readyOptions) {
      const barrier = convertReadySourceToBarrier(name, source, readyOptions);
      return scope.registerReadyBarrier(barrier);
    },
    async waitForConditions(conditionNames, waitOptions = {}) {
      const startedAt = Date.now();
      const normalizedNames = Array.from(
        new Set(conditionNames.map((n) => n.trim()).filter(Boolean)),
      );
      if (normalizedNames.length === 0) {
        return { ready: true, status: "ready", timedOut: [], elapsedMs: 0 };
      }

      const timeoutMs = waitOptions.timeoutMs ?? 5_000;
      const pollIntervalMs = Math.max(15, waitOptions.pollIntervalMs ?? 30);
      const signal = waitOptions.signal;
      const deadline = startedAt + Math.max(20, timeoutMs);

      await scope.flush();
      if (signal?.aborted) {
        return {
          ready: false,
          status: "not_ready",
          timedOut: normalizedNames,
          elapsedMs: Date.now() - startedAt,
        };
      }

      const checkOneName = async (name: string): Promise<boolean> => {
        while (!signal?.aborted) {
          const matches = findActiveBarriers(name);
          if (matches.length > 0) {
            const remaining = Math.max(20, deadline - Date.now());
            const results = await Promise.all(
              matches.map((b) =>
                waitSingleBarrier(b, remaining, pollIntervalMs, signal),
              ),
            );
            if (results.every(Boolean)) return true;
            if (Date.now() >= deadline) return false;
          }
          const remaining = deadline - Date.now();
          if (remaining <= 0) return false;
          await sleepWithAbort(Math.min(pollIntervalMs, remaining), signal);
        }
        return false;
      };

      const outcomes = await Promise.all(
        normalizedNames.map(async (name) => ({
          name,
          ok: await checkOneName(name),
        })),
      );

      await scope.flush();
      const timedOut = outcomes.filter((o) => !o.ok).map((o) => o.name);
      const res: SpotlightWaitForReadyResult = {
        ready: timedOut.length === 0,
        status: timedOut.length === 0 ? "ready" : "not_ready",
        timedOut,
        elapsedMs: Date.now() - startedAt,
      };
      scope.lastReadiness = res;
      return res;
    },
    async waitForReady(waitOptions = {}) {
      const startedAt = Date.now();
      const timeoutMs = waitOptions.timeoutMs ?? 5_000;
      const pollIntervalMs = Math.max(15, waitOptions.pollIntervalMs ?? 40);
      const signal = waitOptions.signal;

      await scope.flush();
      const activeBarriers = [...readyBarriers.values()].filter(
        (b) => !b.enabled || safeCallBoolean(b.enabled, false),
      );
      if (activeBarriers.length === 0 || signal?.aborted) {
        const res: SpotlightWaitForReadyResult = {
          ready: !signal?.aborted,
          status: !signal?.aborted ? "ready" : "not_ready",
          timedOut: [],
          elapsedMs: Date.now() - startedAt,
        };
        scope.lastReadiness = res;
        return res;
      }

      const outcomes = await Promise.all(
        activeBarriers.map(async (barrier) => {
          const ok = await waitSingleBarrier(
            barrier,
            timeoutMs,
            pollIntervalMs,
            signal,
          );
          return { label: barrier.label || barrier.id, ok };
        }),
      );

      await scope.flush();
      const timedOut = outcomes.filter((o) => !o.ok).map((o) => o.label);
      const res: SpotlightWaitForReadyResult = {
        ready: timedOut.length === 0,
        status: timedOut.length === 0 ? "ready" : "not_ready",
        timedOut,
        elapsedMs: Date.now() - startedAt,
      };
      scope.lastReadiness = res;
      return res;
    },
    composeEffectiveUiContext(baseGetter) {
      const base = baseGetter?.() ?? {};
      const merged: Record<string, unknown> =
        base && typeof base === "object"
          ? { ...(base as Record<string, unknown>) }
          : {};
      if (
        includeGlobalAutoDiscovered &&
        defaultScopeRef &&
        defaultScopeRef !== scope
      ) {
        for (const [key, getter] of defaultScopeRef.contextSlices.entries()) {
          try {
            const value = getter();
            if (value !== undefined) {
              merged[key] = value;
            }
          } catch {
            // Ignore transient errors.
          }
        }
      }
      for (const [key, stack] of contextRecords.entries()) {
        // Pick the latest enabled context slice for this key
        for (let i = stack.length - 1; i >= 0; i -= 1) {
          const rec = stack[i]!;
          if (rec.enabled && !safeCallBoolean(rec.enabled, false)) continue;
          try {
            const value = rec.getter();
            if (value !== undefined) {
              merged[key] = value;
            }
          } catch {
            // Ignore transient errors from unmounting component getters.
          }
          break;
        }
      }
      if (!scope.lastReadiness.ready && scope.lastReadiness.timedOut.length > 0) {
        merged._readiness = {
          status: "not_ready",
          ready: false,
          timedOut: [...scope.lastReadiness.timedOut],
        };
      }
      return merged as AgentUiContext;
    },
    collectAllActiveTools(configuredTools) {
      const byName = new Map<string, ClientTool<any, any>>();
      if (includeGlobalAutoDiscovered) {
        for (const tool of getAutoDiscoveredTools()) {
          byName.set(getClientToolDescriptor(tool).name, tool);
        }
        if (defaultScopeRef && defaultScopeRef !== scope) {
          for (const tool of defaultScopeRef.dynamicTools.values()) {
            byName.set(getClientToolDescriptor(tool).name, tool);
          }
        }
      }
      for (const tool of configuredTools) {
        byName.set(
          getClientToolDescriptor(tool).name,
          tool as ClientTool<any, any>,
        );
      }
      for (const [name, stack] of toolRecords.entries()) {
        const active = stack[stack.length - 1];
        if (active) {
          byName.set(name, active.tool);
        }
      }
      return [...byName.values()];
    },
    diagnoseToolAvailability(name, configuredTools, uiContext = {}) {
      const resolved = scope.resolveExecutableTool(
        name,
        configuredTools,
        uiContext,
      );
      return resolved.diagnostic;
    },
    resolveExecutableTool(name, configuredTools, uiContext = {}) {
      // Check dynamic records in this scope first (highest precedence)
      const stack = toolRecords.get(name);
      if (stack && stack.length > 0) {
        const top = stack[stack.length - 1]!;
        if (top.enabled && !safeCallBoolean(top.enabled, false)) {
          return {
            tool: null,
            diagnostic: { name, available: false, reason: "disabled" },
            effects: top.effects,
            requiresReady: top.requiresReady,
          };
        }
        const missingReady = top.requiresReady.filter(
          (label) => !scope.isBarrierReadySync(label),
        );
        if (missingReady.length > 0) {
          return {
            tool: null,
            diagnostic: {
              name,
              available: false,
              reason: "not_ready",
              missingReadyConditions: missingReady,
            },
            effects: top.effects,
            requiresReady: top.requiresReady,
          };
        }
        const when = top.tool[CLIENT_TOOL_META].when;
        if (when && !when(uiContext)) {
          return {
            tool: null,
            diagnostic: { name, available: false, reason: "when_false" },
            effects: top.effects,
            requiresReady: top.requiresReady,
          };
        }
        return {
          tool: top.tool,
          diagnostic: { name, available: true, reason: "active" },
          effects: top.effects,
          requiresReady: top.requiresReady,
        };
      }

      // Check configured static tools & inherited global tools
      const all = scope.collectAllActiveTools(configuredTools);
      const found = all.find(
        (t) => getClientToolDescriptor(t).name === name,
      );
      if (!found) {
        return {
          tool: null,
          diagnostic: { name, available: false, reason: "unregistered" },
          requiresReady: [],
        };
      }

      const meta = found[CLIENT_TOOL_META];
      const reqs = normalizeReadyList(meta.requiresReady);
      const missingReady = reqs.filter(
        (label) => !scope.isBarrierReadySync(label),
      );
      if (missingReady.length > 0) {
        return {
          tool: null,
          diagnostic: {
            name,
            available: false,
            reason: "not_ready",
            missingReadyConditions: missingReady,
          },
          effects: meta.effects,
          requiresReady: reqs,
        };
      }
      if (meta.when && !meta.when(uiContext)) {
        return {
          tool: null,
          diagnostic: { name, available: false, reason: "when_false" },
          effects: meta.effects,
          requiresReady: reqs,
        };
      }
      return {
        tool: found,
        diagnostic: { name, available: true, reason: "active" },
        effects: meta.effects,
        requiresReady: reqs,
      };
    },
    collectActiveToolDescriptors(configuredTools, uiContext = {}) {
      const tools = scope.collectAllActiveTools(configuredTools);
      const descriptors: FrontendToolDescriptorV1[] = [];
      for (const tool of tools) {
        const desc = getClientToolDescriptor(tool);
        const resolved = scope.resolveExecutableTool(
          desc.name,
          configuredTools,
          uiContext,
        );
        if (resolved.tool) {
          descriptors.push(desc);
        }
      }
      return descriptors;
    },
    async getOrCreateManifest({ projectId, frontendBuildId, configuredTools }) {
      const tools = scope.collectAllActiveTools(configuredTools);
      const toolKey = tools
        .map((t) => {
          const d = getClientToolDescriptor(t);
          return `${d.name}@${d.version}`;
        })
        .sort()
        .join(",");
      const cacheKey = `${projectId}::${frontendBuildId}::${catalogRevision}::${toolKey}`;
      if (cachedManifest && cachedManifest.cacheKey === cacheKey) {
        return cachedManifest.manifest;
      }
      const manifest = await createClientToolManifest({
        projectId,
        frontendBuildId,
        tools,
      });
      cachedManifest = { cacheKey, manifest };
      return manifest;
    },
    reset() {
      dynamicTools.clear();
      toolRecords.clear();
      dynamicSkills.clear();
      contextSlices.clear();
      contextRecords.clear();
      readyBarriers.clear();
      toolBarrierRequirements.clear();
      toolEffects.clear();
      scope.lastReadiness = {
        ready: true,
        status: "ready",
        timedOut: [],
        elapsedMs: 0,
      };
      toolMutationListeners.clear();
      scope.runtime = {};
      bumpCatalogRevision();
    },
  };

  return scope;
}

let defaultScopeRef: SpotlightScope | null = null;
const defaultScope = createSpotlightScope({ id: "spotlight-default" });
defaultScopeRef = defaultScope;
let activeFallbackScope: SpotlightScope = defaultScope;
let currentExecutingScope: SpotlightScope | null = null;
const registeredScopes = new Set<SpotlightScope>([defaultScope]);

export function getDefaultSpotlightScope(): SpotlightScope {
  return defaultScope;
}

export function registerManagedScope(scope: SpotlightScope): void {
  registeredScopes.add(scope);
}

export function setActiveSpotlightScope(scope: SpotlightScope): void {
  registeredScopes.add(scope);
  activeFallbackScope = scope;
}

export function withSpotlightScope<T>(scope: SpotlightScope, fn: () => T): T {
  const prev = currentExecutingScope;
  currentExecutingScope = scope;
  try {
    const out = fn();
    if (out instanceof Promise) {
      return out.finally(() => {
        if (currentExecutingScope === scope) {
          currentExecutingScope = prev;
        }
      }) as T;
    }
    currentExecutingScope = prev;
    return out;
  } catch (error) {
    currentExecutingScope = prev;
    throw error;
  }
}

export function getCurrentExecutingSpotlightScope(): SpotlightScope | null {
  return currentExecutingScope;
}

export function getActiveFallbackSpotlightScope(): SpotlightScope {
  return activeFallbackScope;
}

export function resolveCurrentSpotlightScope(
  explicitScope?: SpotlightScope,
): SpotlightScope {
  if (explicitScope) return explicitScope;
  if (currentExecutingScope) return currentExecutingScope;
  return activeFallbackScope;
}

export function resetAllSpotlightScopesForTests(): void {
  for (const scope of registeredScopes) {
    scope.reset();
  }
  registeredScopes.clear();
  registeredScopes.add(defaultScope);
  activeFallbackScope = defaultScope;
  currentExecutingScope = null;
}
