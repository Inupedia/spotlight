import { getCurrentInstance, nextTick, type App, type InjectionKey } from "vue";
import {
  createSpotlightScope as createCoreSpotlightScope,
  getActiveFallbackSpotlightScope,
  getCurrentExecutingSpotlightScope,
  getDefaultSpotlightScope,
  registerManagedScope,
  resetAllSpotlightScopesForTests,
  setActiveSpotlightScope,
  withSpotlightScope,
  type CreateSpotlightScopeOptions,
  type SpotlightActionGroupOptions,
  type SpotlightReadyBarrier,
  type SpotlightReadySource,
  type SpotlightScope,
  type SpotlightToolAvailabilityDiagnostic,
  type SpotlightWaitForReadyOptions,
  type SpotlightWaitForReadyResult,
} from "@inupedia/spotlight-client/core";
import type { ClientTool } from "@inupedia/spotlight-client/core";
import type {
  AgentUiContext,
  FrontendToolDescriptorV1,
  SpotlightSkill,
} from "@inupedia/spotlight-protocol";

export type {
  CreateSpotlightScopeOptions,
  SpotlightActionGroupOptions,
  SpotlightReadyBarrier,
  SpotlightReadySource,
  SpotlightScope,
  SpotlightToolAvailabilityDiagnostic,
  SpotlightWaitForReadyOptions,
  SpotlightWaitForReadyResult,
};

export {
  getDefaultSpotlightScope,
  registerManagedScope,
  setActiveSpotlightScope,
  withSpotlightScope,
};

export const SPOTLIGHT_SCOPE_KEY: InjectionKey<SpotlightScope> = Symbol(
  "inupedia.spotlight.scope",
);

export function createSpotlightScope(
  options: CreateSpotlightScopeOptions = {},
): SpotlightScope {
  const scope = createCoreSpotlightScope({
    ...options,
    flush: options.flush ?? (() => nextTick()),
  });
  registerManagedScope(scope);
  return scope;
}

export function attachScopeToVueApp(app: App, scope: SpotlightScope): void {
  registerManagedScope(scope);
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

export function resolveCurrentSpotlightScope(
  explicitScope?: SpotlightScope,
): SpotlightScope {
  if (explicitScope) return explicitScope;
  const executing = getCurrentExecutingSpotlightScope();
  if (executing) return executing;
  const instance = getCurrentInstance();
  if (instance) {
    const provides = instance as unknown as {
      provides?: Record<symbol, unknown>;
      appContext?: {
        provides?: Record<symbol, unknown>;
        app?: unknown;
      };
    };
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
  return getActiveFallbackSpotlightScope();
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
  resetAllSpotlightScopesForTests();
}
