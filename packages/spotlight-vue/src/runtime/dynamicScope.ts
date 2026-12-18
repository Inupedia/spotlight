import { getCurrentInstance, nextTick, type App, type InjectionKey } from "vue";
import {
  getAutoDiscoveredTools,
  getClientToolDescriptor,
  type ClientTool,
} from "@inupedia/spotlight-client";
import type {
  AgentUiContext,
  FrontendToolDescriptorV1,
  SpotlightSkill,
} from "@inupedia/spotlight-protocol";

export interface SpotlightReadyBarrier {
  id: string;
  label?: string;
  timeoutMs?: number;
  check: () => boolean | Promise<boolean>;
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
}

export interface CreateSpotlightScopeOptions {
  id?: string;
  /**
   * Whether static compile-time `@spotlight` tools are inherited by this scope.
   * Defaults to `true`. Set `false` for strict multi-app sandboxes that should only
   * expose explicitly bound/scoped tools.
   */
  includeGlobalAutoDiscovered?: boolean;
}

export interface SpotlightScope {
  readonly id: string;
  readonly includeGlobalAutoDiscovered: boolean;
  readonly dynamicTools: Map<string, ClientTool<any, any>>;
  readonly dynamicSkills: Map<string, SpotlightSkill>;
  readonly contextSlices: Map<string, () => unknown>;
  readonly readyBarriers: Map<string, SpotlightReadyBarrier>;
  /** Tool-name -> required barrier label(s) that must be ready for the tool to be exposed/invoked. */
  readonly toolBarrierRequirements: Map<string, string[]>;
  lastReadiness: SpotlightWaitForReadyResult;
  /** Arbitrary per-app runtime attachments (populated by `SpotlightVue.install`). */
  runtime: Record<string, unknown>;
  onToolsChanged(listener: () => void): () => void;
  notifyToolsChanged(): void;
  registerTools(
    tools: readonly ClientTool<any, any>[],
    options?: { requiresReady?: string | string[] },
  ): () => void;
  isBarrierReadySync(labelOrId: string): boolean;
  registerSkills(skills: readonly SpotlightSkill[]): () => void;
  registerContextSlice(key: string, getter: () => unknown): () => void;
  registerReadyBarrier(barrier: Omit<SpotlightReadyBarrier, "id"> & { id?: string }): () => void;
  waitForReady(
    options?: SpotlightWaitForReadyOptions,
  ): Promise<SpotlightWaitForReadyResult>;
  composeEffectiveUiContext(
    baseGetter?: () => AgentUiContext | undefined,
  ): AgentUiContext;
  collectAllActiveTools(
    configuredTools: readonly ClientTool<any, any>[],
  ): ClientTool<any, any>[];
  collectActiveToolDescriptors(
    configuredTools: readonly ClientTool<any, any>[],
    uiContext?: Record<string, unknown>,
  ): FrontendToolDescriptorV1[];
  reset(): void;
}

export const SPOTLIGHT_SCOPE_KEY: InjectionKey<SpotlightScope> = Symbol(
  "inupedia.spotlight.scope",
);

let scopeSeq = 0;
let barrierSeq = 0;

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

async function waitSingleBarrier(
  barrier: SpotlightReadyBarrier,
  defaultTimeoutMs: number,
  pollIntervalMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const budgetMs = Math.max(50, barrier.timeoutMs ?? defaultTimeoutMs);
  const deadline = Date.now() + budgetMs;

  while (!signal?.aborted) {
    try {
      const outcome = barrier.check();
      const ready =
        outcome instanceof Promise
          ? await Promise.race([
              outcome.then(Boolean).catch(() => false),
              sleepWithAbort(Math.max(10, deadline - Date.now()), signal).then(
                () => false,
              ),
            ])
          : Boolean(outcome);
      if (ready) return true;
    } catch {
      // Transient error during async mount; keep polling until deadline.
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await sleepWithAbort(Math.min(pollIntervalMs, remaining), signal);
  }
  return false;
}

export function createSpotlightScope(
  options: CreateSpotlightScopeOptions = {},
): SpotlightScope {
  scopeSeq += 1;
  const id = options.id?.trim() || `spotlight-scope-${scopeSeq}`;
  const includeGlobalAutoDiscovered =
    options.includeGlobalAutoDiscovered !== false;

  const dynamicTools = new Map<string, ClientTool<any, any>>();
  const dynamicSkills = new Map<string, SpotlightSkill>();
  const contextSlices = new Map<string, () => unknown>();
  const readyBarriers = new Map<string, SpotlightReadyBarrier>();
  const toolBarrierRequirements = new Map<string, string[]>();
  const toolMutationListeners = new Set<() => void>();

  const notifyToolsChanged = () => {
    for (const listener of toolMutationListeners) {
      listener();
    }
  };

  const scope: SpotlightScope = {
    id,
    includeGlobalAutoDiscovered,
    dynamicTools,
    dynamicSkills,
    contextSlices,
    readyBarriers,
    toolBarrierRequirements,
    lastReadiness: { ready: true, status: "ready", timedOut: [] },
    runtime: {},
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
      const registeredNames: string[] = [];
      const reqList = regOptions?.requiresReady
        ? (Array.isArray(regOptions.requiresReady)
            ? regOptions.requiresReady
            : [regOptions.requiresReady]
          )
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
      for (const tool of tools) {
        const desc = getClientToolDescriptor(tool);
        dynamicTools.set(desc.name, tool);
        registeredNames.push(desc.name);
        if (reqList.length > 0) {
          toolBarrierRequirements.set(desc.name, reqList);
        }
      }
      if (registeredNames.length > 0) {
        notifyToolsChanged();
      }
      return () => {
        let mutated = false;
        for (const name of registeredNames) {
          const current = dynamicTools.get(name);
          if (current && tools.includes(current)) {
            dynamicTools.delete(name);
            toolBarrierRequirements.delete(name);
            mutated = true;
          }
        }
        if (mutated) {
          notifyToolsChanged();
        }
      };
    },
    isBarrierReadySync(labelOrId) {
      const target = labelOrId.trim();
      if (!target) return true;
      for (const barrier of readyBarriers.values()) {
        if (barrier.label === target || barrier.id === target) {
          try {
            const out = barrier.check();
            if (out instanceof Promise) {
              return !scope.lastReadiness.timedOut.includes(target);
            }
            return Boolean(out);
          } catch {
            return false;
          }
        }
      }
      // If no barrier with that label is currently mounted, check timedOut snapshot
      return !scope.lastReadiness.timedOut.includes(target);
    },
    registerSkills(skills) {
      const names: string[] = [];
      for (const skill of skills) {
        dynamicSkills.set(skill.name, skill);
        names.push(skill.name);
      }
      return () => {
        for (const name of names) {
          dynamicSkills.delete(name);
        }
      };
    },
    registerContextSlice(key, getter) {
      const trimmed = key.trim();
      if (!trimmed) return () => {};
      contextSlices.set(trimmed, getter);
      return () => {
        if (contextSlices.get(trimmed) === getter) {
          contextSlices.delete(trimmed);
        }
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
    async waitForReady(waitOptions = {}) {
      const timeoutMs = waitOptions.timeoutMs ?? 5_000;
      const pollIntervalMs = Math.max(15, waitOptions.pollIntervalMs ?? 40);
      const signal = waitOptions.signal;

      await nextTick();
      if (readyBarriers.size === 0 || signal?.aborted) {
        const res: SpotlightWaitForReadyResult = {
          ready: !signal?.aborted,
          status: !signal?.aborted ? "ready" : "not_ready",
          timedOut: [],
        };
        scope.lastReadiness = res;
        return res;
      }

      const snapshot = [...readyBarriers.values()];
      const outcomes = await Promise.all(
        snapshot.map(async (barrier) => {
          const ok = await waitSingleBarrier(
            barrier,
            timeoutMs,
            pollIntervalMs,
            signal,
          );
          return { label: barrier.label || barrier.id, ok };
        }),
      );

      await nextTick();
      const timedOut = outcomes.filter((o) => !o.ok).map((o) => o.label);
      const res: SpotlightWaitForReadyResult = {
        ready: timedOut.length === 0,
        status: timedOut.length === 0 ? "ready" : "not_ready",
        timedOut,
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
      for (const [key, getter] of contextSlices.entries()) {
        try {
          const value = getter();
          if (value !== undefined) {
            merged[key] = value;
          }
        } catch {
          // Ignore transient errors from unmounting component getters.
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
        byName.set(getClientToolDescriptor(tool).name, tool);
      }
      for (const tool of dynamicTools.values()) {
        byName.set(getClientToolDescriptor(tool).name, tool);
      }
      return [...byName.values()];
    },
    collectActiveToolDescriptors(configuredTools, uiContext = {}) {
      const tools = scope.collectAllActiveTools(configuredTools);
      const descriptors: FrontendToolDescriptorV1[] = [];
      for (const tool of tools) {
        const desc = getClientToolDescriptor(tool);
        const requiredBarriers = toolBarrierRequirements.get(desc.name);
        if (
          requiredBarriers &&
          requiredBarriers.some((label) => !scope.isBarrierReadySync(label))
        ) {
          continue;
        }
        const meta = (
          tool as unknown as {
            [key: symbol]: { when?: (ctx: Record<string, unknown>) => boolean };
          }
        )[Symbol.for("inupedia.spotlight.client-tool")];
        if (!meta?.when || meta.when(uiContext)) {
          descriptors.push(desc);
        }
      }
      return descriptors;
    },
    reset() {
      dynamicTools.clear();
      dynamicSkills.clear();
      contextSlices.clear();
      readyBarriers.clear();
      toolBarrierRequirements.clear();
      scope.lastReadiness = { ready: true, status: "ready", timedOut: [] };
      toolMutationListeners.clear();
      scope.runtime = {};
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

export function registerManagedScope(scope: SpotlightScope): void {
  registeredScopes.add(scope);
}

export function setActiveSpotlightScope(scope: SpotlightScope): void {
  registeredScopes.add(scope);
  activeFallbackScope = scope;
}

export function attachScopeToVueApp(app: App, scope: SpotlightScope): void {
  registeredScopes.add(scope);
  (
    app as unknown as { __spotlightScope?: SpotlightScope }
  ).__spotlightScope = scope;
  app.provide(SPOTLIGHT_SCOPE_KEY, scope);
}

export function getSpotlightScopeForApp(
  app: unknown,
): SpotlightScope | undefined {
  return (app as { __spotlightScope?: SpotlightScope } | null | undefined)
    ?.__spotlightScope;
}

export function withSpotlightScope<T>(
  scope: SpotlightScope,
  fn: () => T,
): T {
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

export function resolveCurrentSpotlightScope(
  explicitScope?: SpotlightScope,
): SpotlightScope {
  if (explicitScope) return explicitScope;
  if (currentExecutingScope) return currentExecutingScope;
  const instance = getCurrentInstance();
  if (instance) {
    const provides = (
      instance as unknown as {
        provides?: Record<symbol, unknown>;
        appContext?: {
          provides?: Record<symbol, unknown>;
          app?: unknown;
        };
      }
    );
    const provided =
      (provides.provides?.[SPOTLIGHT_SCOPE_KEY as unknown as symbol] as
        | SpotlightScope
        | undefined) ??
      (provides.appContext?.provides?.[
        SPOTLIGHT_SCOPE_KEY as unknown as symbol
      ] as SpotlightScope | undefined) ??
      getSpotlightScopeForApp(provides.appContext?.app);
    if (provided) return provided;
  }
  return activeFallbackScope;
}

export function onDynamicToolsChanged(
  listener: () => void,
  scope?: SpotlightScope,
): () => void {
  return resolveCurrentSpotlightScope(scope).onToolsChanged(listener);
}

export function registerDynamicTools(
  tools: readonly ClientTool<any, any>[],
  scope?: SpotlightScope,
): () => void {
  return resolveCurrentSpotlightScope(scope).registerTools(tools);
}

export function registerDynamicSkills(
  skills: readonly SpotlightSkill[],
  scope?: SpotlightScope,
): () => void {
  return resolveCurrentSpotlightScope(scope).registerSkills(skills);
}

export function getDynamicTools(
  scope?: SpotlightScope,
): ClientTool<any, any>[] {
  return [...resolveCurrentSpotlightScope(scope).dynamicTools.values()];
}

export function getDynamicSkills(scope?: SpotlightScope): SpotlightSkill[] {
  return [...resolveCurrentSpotlightScope(scope).dynamicSkills.values()];
}

export function registerDynamicContextSlice(
  key: string,
  getter: () => unknown,
  scope?: SpotlightScope,
): () => void {
  return resolveCurrentSpotlightScope(scope).registerContextSlice(key, getter);
}

export function composeEffectiveUiContext(
  baseGetter?: () => AgentUiContext | undefined,
  scope?: SpotlightScope,
): AgentUiContext {
  return resolveCurrentSpotlightScope(scope).composeEffectiveUiContext(
    baseGetter,
  );
}

export function collectAllActiveTools(
  configuredTools: readonly ClientTool<any, any>[],
  scope?: SpotlightScope,
): ClientTool<any, any>[] {
  return resolveCurrentSpotlightScope(scope).collectAllActiveTools(
    configuredTools,
  );
}

export function collectActiveToolDescriptors(
  configuredTools: readonly ClientTool<any, any>[],
  uiContext: Record<string, unknown> = {},
  scope?: SpotlightScope,
): FrontendToolDescriptorV1[] {
  return resolveCurrentSpotlightScope(scope).collectActiveToolDescriptors(
    configuredTools,
    uiContext,
  );
}

export function resetDynamicScopeForTests(): void {
  for (const scope of registeredScopes) {
    scope.reset();
  }
  registeredScopes.clear();
  registeredScopes.add(defaultScope);
  activeFallbackScope = defaultScope;
  currentExecutingScope = null;
}
