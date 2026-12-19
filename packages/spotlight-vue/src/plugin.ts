import type { App, InjectionKey } from "vue";
import { createPinia, getActivePinia } from "pinia";
import {
  createClientToolManifest,
  createClientToolRegistry,
  createSpotlightAppClient,
  createSpotlightHttp,
  onAutoDiscoveredTool,
  type ClientTool,
  type SpotlightAppClient,
  type SpotlightHttp,
} from "@inupedia/spotlight-client";
import {
  defineSpotlightConfig,
  SPOTLIGHT_CONFIG_KEY,
  type SpotlightConfig,
  type SpotlightVuePluginOptions,
} from "./config.js";
import { vSpotlight } from "./directives/vSpotlight.js";
import {
  mountSpotlightShell,
  unmountSpotlightShellForTests,
} from "./mountShell.js";
import {
  attachScopeToVueApp,
  collectAllActiveTools,
  createSpotlightScope,
  getDynamicSkills,
  onDynamicToolsChanged,
  resetDynamicScopeForTests,
  resolveCurrentSpotlightScope,
  setActiveSpotlightScope,
  SPOTLIGHT_SCOPE_KEY,
  type SpotlightScope,
} from "./runtime/dynamicScope.js";

export type SpotlightClientToolRegistry = ReturnType<
  typeof createClientToolRegistry
>;

export const SPOTLIGHT_HTTP_KEY: InjectionKey<SpotlightHttp> =
  Symbol("spotlight-http");
export const SPOTLIGHT_CLIENT_TOOLS_KEY: InjectionKey<SpotlightClientToolRegistry> =
  Symbol("spotlight-client-tools");
export const SPOTLIGHT_APP_CLIENT_KEY: InjectionKey<SpotlightAppClient> =
  Symbol("spotlight-app-client");

interface ScopeRuntimeState {
  config: SpotlightConfig;
  http: SpotlightHttp;
  clientTools: SpotlightClientToolRegistry;
  appClient: SpotlightAppClient;
  disposeAutoSync: () => void;
  disposeDynamicSync: () => void;
}

const activeScopeCleanupFns = new Set<() => void>();

function getScopeRuntime(
  explicitScope?: SpotlightScope,
): ScopeRuntimeState | undefined {
  const scope = resolveCurrentSpotlightScope(explicitScope);
  return scope.runtime.pluginState as ScopeRuntimeState | undefined;
}

export function resolveConfiguredStaticTools(
  config: SpotlightConfig,
): ClientTool<any, any>[] {
  const direct =
    typeof config.tools === "function" ? config.tools() : (config.tools ?? []);
  const resources =
    typeof config.resources === "function"
      ? config.resources()
      : (config.resources ?? []);
  return [
    ...direct,
    ...resources.flatMap((resource) => resource.tools),
  ] as ClientTool<any, any>[];
}

function syncScopeClientToolRegistry(
  scope: SpotlightScope,
  config: SpotlightConfig,
  existing?: SpotlightClientToolRegistry | null,
): SpotlightClientToolRegistry {
  const allTools = collectAllActiveTools(
    resolveConfiguredStaticTools(config),
    scope,
  );
  if (!existing) {
    return createClientToolRegistry(allTools);
  }
  for (const tool of allTools) {
    existing.register(tool, { replace: true });
  }
  const nextNames = new Set(
    createClientToolRegistry(allTools).descriptors.map((d) => d.name),
  );
  for (const desc of [...existing.descriptors]) {
    if (!nextNames.has(desc.name)) {
      existing.unregister(desc.name);
    }
  }
  return existing;
}

export function getSpotlightConfig(scope?: SpotlightScope): SpotlightConfig {
  const state = getScopeRuntime(scope);
  if (!state?.config) {
    throw new Error(
      "Spotlight is not installed. Call app.use(createSpotlight({ ... })) in main.ts",
    );
  }
  return state.config;
}

export function getSpotlightHttp(scope?: SpotlightScope): SpotlightHttp {
  const state = getScopeRuntime(scope);
  if (state?.http) return state.http;
  const config = getSpotlightConfig(scope);
  return createSpotlightHttp(config);
}

export function getSpotlightClientTools(
  scope?: SpotlightScope,
): SpotlightClientToolRegistry {
  const resolvedScope = resolveCurrentSpotlightScope(scope);
  const state = getScopeRuntime(resolvedScope);
  if (!state) {
    const config = getSpotlightConfig(resolvedScope);
    return syncScopeClientToolRegistry(resolvedScope, config, null);
  }
  state.clientTools = syncScopeClientToolRegistry(
    resolvedScope,
    state.config,
    state.clientTools,
  );
  return state.clientTools;
}

export function getSpotlightAppClient(
  scope?: SpotlightScope,
): SpotlightAppClient {
  const state = getScopeRuntime(scope);
  if (!state?.appClient) {
    throw new Error(
      "Spotlight App Client is not initialized. Call app.use(createSpotlight({ ... }))",
    );
  }
  return state.appClient;
}

/** Reset all managed runtime scopes and shells (tests / HMR). */
export function resetSpotlightRuntimeForTests(): void {
  unmountSpotlightShellForTests();
  for (const cleanup of [...activeScopeCleanupFns]) {
    cleanup();
  }
  activeScopeCleanupFns.clear();
  resetDynamicScopeForTests();
}

export const SpotlightVue = {
  install(appValue: unknown, options: SpotlightVuePluginOptions): void {
    const app = appValue as App;
    const globalProps = (app.config?.globalProperties ?? {}) as Record<
      string,
      unknown
    >;
    if (!globalProps.$pinia && !getActivePinia()) {
      app.use(createPinia());
    }
    app.directive("spotlight", vSpotlight);

    const config = defineSpotlightConfig(
      "config" in options && options.config ? options.config : options,
    );

    const scope =
      config.scope ??
      createSpotlightScope({
        id: `app-${config.projectId}`,
        includeGlobalAutoDiscovered: config.isolateAutoDiscovered !== true,
      });

    attachScopeToVueApp(app, scope);
    setActiveSpotlightScope(scope);

    const http = createSpotlightHttp(config);
    const clientTools = syncScopeClientToolRegistry(scope, config, null);

    const disposeAutoSync = scope.includeGlobalAutoDiscovered
      ? onAutoDiscoveredTool(() => {
          syncScopeClientToolRegistry(scope, config, clientTools);
        })
      : () => {};

    const disposeDynamicSync = onDynamicToolsChanged(() => {
      syncScopeClientToolRegistry(scope, config, clientTools);
    }, scope);

    const frontendBuildId = config.frontendBuildId?.trim() || "development";
    const appClient = createSpotlightAppClient({
      serverUrl: config.serverUrl,
      apiKey: config.apiKey,
      getAuthToken: config.getAuthToken,
      projectId: config.projectId,
      environmentId: config.environmentId,
      tenantId: config.tenantId,
      skillVersion: config.skillVersion,
      instanceId: scope.id,
      subjectId: () => config.getMemorySubjectId?.() ?? undefined,
      scope,
      activeToolRefs: true,
      legacyGlobalReadyWait: config.legacyGlobalReadyWait,
      clientInfo: {
        name: "spotlight-vue",
        title: "Spotlight Vue",
        version: "1.2.0",
      },
      toolManifest: () =>
        scope.getOrCreateManifest({
          projectId: config.projectId,
          frontendBuildId,
          configuredTools: resolveConfiguredStaticTools(config),
        }),
      skills: () => {
        const resolvedResources =
          typeof config.resources === "function"
            ? config.resources()
            : (config.resources ?? []);
        const skills =
          config.getSkillsForRun?.() ??
          (typeof config.skills === "function"
            ? config.skills()
            : config.skills) ??
          [];
        return [
          ...skills,
          ...resolvedResources.flatMap((resource) =>
            resource.skill ? [resource.skill] : [],
          ),
          ...getDynamicSkills(scope),
        ];
      },
    });

    const runtimeState: ScopeRuntimeState = {
      config,
      http,
      clientTools,
      appClient,
      disposeAutoSync,
      disposeDynamicSync,
    };
    scope.runtime.pluginState = runtimeState;

    const cleanup = () => {
      disposeAutoSync();
      disposeDynamicSync();
      delete scope.runtime.pluginState;
      activeScopeCleanupFns.delete(cleanup);
    };
    activeScopeCleanupFns.add(cleanup);

    app.provide(SPOTLIGHT_CONFIG_KEY, config);
    app.provide(SPOTLIGHT_HTTP_KEY, http);
    app.provide(SPOTLIGHT_CLIENT_TOOLS_KEY, clientTools);
    app.provide(SPOTLIGHT_APP_CLIENT_KEY, appClient);

    const resolvedMode =
      options.enabled === false || options.mode === "headless"
        ? "headless"
        : options.mode ??
          (options.avatarEnabled === true || options.voice?.enabled === true
            ? "full"
            : "lite");
    app.config.globalProperties.$spotlightEnabled = resolvedMode !== "headless";
    app.config.globalProperties.$spotlightMode = resolvedMode;
    app.config.globalProperties.$spotlightAvatarEnabled =
      options.avatarEnabled === true;

    void mountSpotlightShell(app, options, scope);
  },
};

export {
  defineSpotlightConfig,
  SPOTLIGHT_CONFIG_KEY,
  SPOTLIGHT_SCOPE_KEY,
  type SpotlightConfig,
  type SpotlightVuePluginOptions,
  type SpotlightScope,
};
