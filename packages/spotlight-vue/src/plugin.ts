import type { App, InjectionKey } from "vue";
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
  collectAllActiveTools,
  getDynamicSkills,
  onDynamicToolsChanged,
  resetDynamicScopeForTests,
} from "./runtime/dynamicScope.js";

export const SPOTLIGHT_HTTP_KEY: InjectionKey<SpotlightHttp> =
  Symbol("spotlight-http");
export type SpotlightClientToolRegistry = ReturnType<
  typeof createClientToolRegistry
>;
export const SPOTLIGHT_CLIENT_TOOLS_KEY: InjectionKey<SpotlightClientToolRegistry> =
  Symbol("spotlight-client-tools");
export const SPOTLIGHT_APP_CLIENT_KEY: InjectionKey<SpotlightAppClient> =
  Symbol("spotlight-app-client");

let installedConfig: SpotlightConfig | null = null;
let installedHttp: SpotlightHttp | null = null;
let installedClientTools: SpotlightClientToolRegistry | null = null;
let installedAppClient: SpotlightAppClient | null = null;
let disposeAutoSync: (() => void) | null = null;
let disposeDynamicSync: (() => void) | null = null;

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

function syncClientToolRegistry(): SpotlightClientToolRegistry {
  const config = getSpotlightConfig();
  const allTools = collectAllActiveTools(resolveConfiguredStaticTools(config));
  if (!installedClientTools) {
    installedClientTools = createClientToolRegistry(allTools);
    return installedClientTools;
  }
  const activeNames = new Set<string>();
  for (const tool of allTools) {
    installedClientTools.register(tool, { replace: true });
    activeNames.add(tool.name);
  }
  const nextNames = new Set(
    createClientToolRegistry(allTools).descriptors.map((d) => d.name),
  );
  for (const desc of [...installedClientTools.descriptors]) {
    if (!nextNames.has(desc.name)) {
      installedClientTools.unregister(desc.name);
    }
  }
  return installedClientTools;
}

export function getSpotlightConfig(): SpotlightConfig {
  if (!installedConfig) {
    throw new Error(
      "Spotlight is not installed. Call app.use(createSpotlight({ ... })) in main.ts",
    );
  }
  return installedConfig;
}

export function getSpotlightHttp(): SpotlightHttp {
  if (!installedHttp) {
    const config = getSpotlightConfig();
    installedHttp = createSpotlightHttp(config);
  }
  return installedHttp;
}

export function getSpotlightClientTools(): SpotlightClientToolRegistry {
  if (!installedClientTools) {
    return syncClientToolRegistry();
  }
  return installedClientTools;
}

export function getSpotlightAppClient(): SpotlightAppClient {
  if (!installedAppClient) {
    throw new Error(
      "Spotlight App Client is not initialized. Call app.use(createSpotlight({ ... }))",
    );
  }
  return installedAppClient;
}

/** Reset singletons (tests / HMR). */
export function resetSpotlightRuntimeForTests(): void {
  unmountSpotlightShellForTests();
  disposeAutoSync?.();
  disposeAutoSync = null;
  disposeDynamicSync?.();
  disposeDynamicSync = null;
  resetDynamicScopeForTests();
  installedConfig = null;
  installedHttp = null;
  installedClientTools = null;
  installedAppClient = null;
}

export const SpotlightVue = {
  install(appValue: unknown, options: SpotlightVuePluginOptions): void {
    const app = appValue as App;
    app.directive("spotlight", vSpotlight);

    const config = defineSpotlightConfig(
      "config" in options && options.config ? options.config : options,
    );
    installedConfig = config;
    installedHttp = createSpotlightHttp(config);
    installedClientTools = null;
    installedClientTools = syncClientToolRegistry();

    disposeAutoSync?.();
    disposeDynamicSync?.();
    disposeAutoSync = onAutoDiscoveredTool(() => {
      if (installedConfig) syncClientToolRegistry();
    });
    disposeDynamicSync = onDynamicToolsChanged(() => {
      if (installedConfig) syncClientToolRegistry();
    });

    const frontendBuildId = config.frontendBuildId?.trim() || "development";
    installedAppClient = createSpotlightAppClient({
      serverUrl: config.serverUrl,
      apiKey: config.apiKey,
      getAuthToken: config.getAuthToken,
      projectId: config.projectId,
      clientInfo: {
        name: "spotlight-vue",
        title: "Spotlight Vue",
        version: "1.0.0-rc.1",
      },
      toolManifest: () =>
        createClientToolManifest({
          projectId: config.projectId,
          frontendBuildId,
          tools: collectAllActiveTools(resolveConfiguredStaticTools(config)),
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
          ...getDynamicSkills(),
        ];
      },
    });

    app.provide(SPOTLIGHT_CONFIG_KEY, config);
    app.provide(SPOTLIGHT_HTTP_KEY, installedHttp);
    app.provide(SPOTLIGHT_CLIENT_TOOLS_KEY, installedClientTools);
    app.provide(SPOTLIGHT_APP_CLIENT_KEY, installedAppClient);

    app.config.globalProperties.$spotlightEnabled = options.enabled !== false;
    app.config.globalProperties.$spotlightAvatarEnabled =
      options.avatarEnabled === true;

    mountSpotlightShell(app, options);
  },
};

export {
  defineSpotlightConfig,
  SPOTLIGHT_CONFIG_KEY,
  type SpotlightConfig,
  type SpotlightVuePluginOptions,
};
