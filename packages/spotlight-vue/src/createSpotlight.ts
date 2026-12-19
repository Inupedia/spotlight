import type { App } from "vue";
import {
  defineTool,
  normalizeActionEntries,
  type ClientTool,
  type SpotlightActionEntry,
  type SpotlightResourceProvider,
} from "@inupedia/spotlight-client";
import type {
  AgentUiContext,
  SpotlightSkill,
  SpotlightVoiceConfig,
} from "@inupedia/spotlight-protocol";
import type { SpotlightAvatarConfig } from "./avatar/config.js";
import { registerSpineAvatarEngine } from "./avatar/spine/spineAvatar.js";
import { elementPlusAdapter } from "./adapters/elementPlusAdapter.js";
import type {
  SpotlightConfig,
  SpotlightQuickPanelActions,
  SpotlightUiMode,
} from "./config.js";
import { SpotlightVue } from "./plugin.js";
import type { SpotlightUiPrompts } from "./remote/meta.js";
import {
  createSpotlightScope,
  registerDynamicContextSlice,
  registerDynamicTools,
  type SpotlightScope,
} from "./runtime/dynamicScope.js";

/** Minimal structural interface matching Vue Router 4 without hard peer coupling. */
export interface SpotlightRouterLike {
  currentRoute: {
    value: {
      path: string;
      fullPath?: string;
      name?: string | symbol | null;
      meta?: Record<string, unknown>;
      params?: Record<string, unknown>;
      query?: Record<string, unknown>;
    };
  };
  getRoutes(): Array<{
    path: string;
    name?: string | symbol;
    meta?: Record<string, unknown>;
    redirect?: unknown;
  }>;
  push(to: string | Record<string, unknown>): Promise<unknown>;
  isReady?(): Promise<void>;
  afterEach?(guard: () => void): () => void;
  addRoute?(...args: any[]): () => void;
  removeRoute?(name: string | symbol): void;
}

export interface SpotlightRuntimeAdapter {
  name: string;
  setup(context: { app: App; scope: SpotlightScope; router?: SpotlightRouterLike }): (() => void) | void;
}

declare const __SPOTLIGHT_DEFAULT_PROJECT_ID__: string | undefined;
declare const __SPOTLIGHT_DEFAULT_BUILD_ID__: string | undefined;

export interface SpotlightFeaturePlugin {
  readonly name: string;
  apply(target: CreateSpotlightOptions): void;
}

/**
 * Composable voice STT/TTS plugin for `createSpotlight({ plugins: [voicePlugin()] })`.
 * Automatically upgrades UI mode from `"lite"` to `"full"`.
 */
export function voicePlugin(
  config: SpotlightVoiceConfig = { enabled: true },
): SpotlightFeaturePlugin {
  return {
    name: "spotlight:voice",
    apply(target) {
      target.voice = {
        ...target.voice,
        ...config,
        enabled: config.enabled ?? true,
      };
      if (!target.mode) {
        target.mode = "full";
      }
    },
  };
}

/**
 * Composable Spine/Live2D digital-human plugin for `createSpotlight({ plugins: [avatarPlugin()] })`.
 * Automatically upgrades UI mode from `"lite"` to `"full"`.
 */
export function avatarPlugin(
  config: SpotlightAvatarConfig & {
    engine?: () => Promise<{
      Application: any;
      Assets: any;
      Spine: any;
    }>;
  } = {},
): SpotlightFeaturePlugin {
  const { engine, ...avatarCfg } = config;
  return {
    name: "spotlight:avatar",
    apply(target) {
      if (engine) {
        registerSpineAvatarEngine(engine);
      }
      target.avatarEnabled = true;
      target.avatar = {
        ...target.avatar,
        ...avatarCfg,
      };
      if (!target.mode) {
        target.mode = "full";
      }
    },
  };
}

export interface CreateSpotlightOptions {
  /** Project identifier matching Spotlight Server's `projectId` (auto-derived from `package.json#name` or `VITE_SPOTLIGHT_PROJECT_ID` when omitted). */
  projectId?: string;
  /** Spotlight Server base URL (defaults to `VITE_SPOTLIGHT_SERVER_URL` or `"/spotlight-api"` when omitted). */
  server?: string;
  /** Alias for `server` (backward compatible with `SpotlightConfig`). */
  serverUrl?: string;
  /** Optional static API key (defaults to `VITE_SPOTLIGHT_API_KEY` when omitted). */
  apiKey?: string;
  /** Optional dynamic bearer JWT / auth token provider. */
  getAuthToken?: () => string | null | undefined | Promise<string | null | undefined>;
  /** Optional Vue Router 4 instance for L0 zero-code dynamic route discovery & navigation (auto-detected from `app` if installed prior). */
  router?: SpotlightRouterLike;
  /** Optional Pinia instance (auto-detected from `app` or created automatically when omitted). */
  pinia?: unknown;
  /** UI footprint mode: `"lite"` (default), `"full"`, or `"headless"`. */
  mode?: SpotlightUiMode;
  /** UI activation strategy: `"on-demand"` (zero UI mount at boot) or `"eager"` (1.1.1 default). */
  activation?: import("./config.js").SpotlightActivationMode;
  /** Optional deployment environment ID verified against server. */
  environmentId?: string;
  /** Optional tenant ID for cache & storage isolation. */
  tenantId?: string;
  /** Optional precompiled skill content digest from `virtual:spotlight/skills`. */
  skillVersion?: string;
  /** Legacy compatibility option: wait for ALL barriers after every tool call. */
  legacyGlobalReadyWait?: boolean;
  /** Generic quick actions referencing registered tool IDs. */
  quickActions?: import("./config.js").SpotlightQuickAction[];
  /** Optional feature plugins such as `voicePlugin()` and `avatarPlugin()`. */
  plugins?: SpotlightFeaturePlugin[];
  /** Automatically enable detected safe UI library adapters such as `elementPlusAdapter()` (default: `true`). */
  autoAdapters?: boolean;
  /** Optional initial global tools (merged automatically with `@spotlight` & `useSpotlight` tools). */
  tools?:
    | Record<string, SpotlightActionEntry>
    | ClientTool<any, any>[]
    | (() => ClientTool<any, any>[]);
  /** Optional resource providers. */
  resources?:
    | SpotlightResourceProvider[]
    | (() => SpotlightResourceProvider[]);
  /** Optional domain skills. */
  skills?: SpotlightSkill[] | (() => SpotlightSkill[]);
  getSkillsForRun?: () => SpotlightSkill[];
  /** Optional UI / component library adapters (e.g. `elementPlusAdapter()`). */
  adapters?: SpotlightRuntimeAdapter[];
  /** Optional explicit runtime scope for multi-instance isolation. */
  scope?: SpotlightScope;
  /** When true, do not inherit global static `@spotlight` tools into this instance. */
  isolateAutoDiscovered?: boolean;
  /** Max time (ms) to wait for `useSpotlightReady` barriers after navigation/tool calls. Defaults to 5000ms. */
  pageReadyTimeoutMs?: number;
  /** Optional global UI context getter (merged with router & `useSpotlightContext` slices). */
  context?: () => AgentUiContext;
  getUiContext?: () => AgentUiContext;
  getMemorySubjectId?: () => string | null | undefined;
  approveTool?: SpotlightConfig["approveTool"];
  frontendBuildId?: string;
  uiPromptsFallback?: SpotlightUiPrompts;
  quickPanelActions?: SpotlightQuickPanelActions;
  getSuggestedQuestions?: SpotlightConfig["getSuggestedQuestions"];
  enabled?: boolean;
  avatarEnabled?: boolean;
  avatar?: SpotlightAvatarConfig;
  voice?: SpotlightVoiceConfig;
}

interface RouterObserverBucket {
  listeners: Set<() => void>;
  origAddRoute?: SpotlightRouterLike["addRoute"];
  origRemoveRoute?: SpotlightRouterLike["removeRoute"];
}

const instrumentedRouters = new WeakMap<SpotlightRouterLike, RouterObserverBucket>();

function observeRouterMutations(
  router: SpotlightRouterLike,
  onMutated: () => void,
): () => void {
  let bucket = instrumentedRouters.get(router);
  if (!bucket) {
    bucket = {
      listeners: new Set(),
      origAddRoute: router.addRoute,
      origRemoveRoute: router.removeRoute,
    };
    instrumentedRouters.set(router, bucket);

    const notifyAll = () => {
      for (const listener of bucket!.listeners) {
        listener();
      }
    };

    if (typeof router.addRoute === "function") {
      const origAddRoute = router.addRoute.bind(router);
      router.addRoute = (...args: any[]) => {
        const removeDisposer = origAddRoute(...args);
        queueMicrotask(notifyAll);
        return () => {
          removeDisposer?.();
          queueMicrotask(notifyAll);
        };
      };
    }

    if (typeof router.removeRoute === "function") {
      const origRemoveRoute = router.removeRoute.bind(router);
      router.removeRoute = (name: string | symbol) => {
        origRemoveRoute(name);
        queueMicrotask(notifyAll);
      };
    }
  }

  bucket.listeners.add(onMutated);
  const removeAfterEach =
    typeof router.afterEach === "function"
      ? router.afterEach(() => {
          onMutated();
        })
      : undefined;

  if (typeof router.isReady === "function") {
    void router
      .isReady()
      .then(() => onMutated())
      .catch(() => {});
  }

  return () => {
    if (bucket) {
      bucket.listeners.delete(onMutated);
      if (bucket.listeners.size === 0) {
        if (bucket.origAddRoute) router.addRoute = bucket.origAddRoute;
        if (bucket.origRemoveRoute) router.removeRoute = bucket.origRemoveRoute;
        instrumentedRouters.delete(router);
      }
    }
    removeAfterEach?.();
  };
}

function installDynamicRouterIntegration(
  router: SpotlightRouterLike,
  scope: SpotlightScope,
  pageReadyTimeoutMs = 5_000,
): () => void {
  const disposeContext = registerDynamicContextSlice(
    "route",
    () => {
      const current = router.currentRoute?.value;
      if (!current) return undefined;
      const title =
        typeof current.meta?.title === "string"
          ? current.meta.title
          : undefined;
      return {
        path: current.path,
        ...(current.name ? { name: String(current.name) } : {}),
        ...(title ? { title } : {}),
        ...(current.params && Object.keys(current.params).length > 0
          ? { params: current.params }
          : {}),
        ...(current.query && Object.keys(current.query).length > 0
          ? { query: current.query }
          : {}),
      };
    },
    scope,
  );

  let unregisterRouteTool: (() => void) | null = null;
  let lastDigest = "";

  const computeNavigableCatalog = () => {
    const seen = new Map<string, { path: string; title: string }>();
    for (const r of router.getRoutes()) {
      if (
        !r.path ||
        r.path.includes(":") ||
        r.path.includes("*") ||
        r.meta?.spotlight === false ||
        r.meta?.hidden === true
      ) {
        continue;
      }
      const title =
        typeof r.meta?.title === "string" && r.meta.title.trim()
          ? r.meta.title.trim()
          : r.name
            ? String(r.name)
            : r.path;
      if (!seen.has(r.path)) {
        seen.set(r.path, { path: r.path, title });
      }
    }
    return [...seen.values()];
  };

  const syncRouterTool = () => {
    const routeCatalog = computeNavigableCatalog();
    const pathList = routeCatalog.map((r) => r.path);
    const digest = JSON.stringify(routeCatalog);
    if (digest === lastDigest) return;
    lastDigest = digest;

    if (unregisterRouteTool) {
      unregisterRouteTool();
      unregisterRouteTool = null;
    }

    if (pathList.length <= 1) {
      return;
    }

    const summaryLines = routeCatalog
      .slice(0, 40)
      .map((r) => `${r.path} (${r.title})`)
      .join("、");

    const tool = defineTool({
      name: "navigateToRoute",
      description: `跳转到应用内指定路由页面。当前可用页面：${summaryLines}`,
      tier: "navigate",
      sideEffect: "ui",
      replayPolicy: "safe",
      riskLevel: "low",
      schema: {
        input: {
          type: "object",
          properties: {
            path: {
              type: "string",
              ...(pathList.length <= 60 ? { enum: pathList } : {}),
              description: "目标路由路径",
            },
          },
          required: ["path"],
          additionalProperties: false,
        },
      },
      handler: async (input: { path: string }) => {
        const targetPath = String(input?.path ?? "").trim();
        if (!targetPath) {
          return { ok: false, error: "path 不能为空" };
        }
        const liveCatalog = computeNavigableCatalog();
        const allowed = liveCatalog.some((r) => r.path === targetPath);
        if (!allowed) {
          return {
            ok: false,
            error: `目标页面不可访问或未授权：${targetPath}`,
          };
        }
        await router.push(targetPath);
        if (typeof router.isReady === "function") {
          await router.isReady().catch(() => {});
        }
        const readiness = await scope.waitForReady({
          timeoutMs: pageReadyTimeoutMs,
        });
        // Re-sync in case navigation guard dynamically added child routes.
        syncRouterTool();
        const matched = liveCatalog.find((r) => r.path === targetPath);
        return {
          ok: true,
          status: readiness.status,
          path: router.currentRoute?.value?.path ?? targetPath,
          ...(matched?.title ? { title: matched.title } : {}),
          pageReady: readiness.ready,
          ...(readiness.timedOut.length > 0
            ? {
                timedOut: readiness.timedOut,
                pendingBarriers: readiness.timedOut,
              }
            : {}),
        };
      },
    });

    unregisterRouteTool = registerDynamicTools([tool], scope);
  };

  syncRouterTool();
  const disposeObserver = observeRouterMutations(router, syncRouterTool);

  return () => {
    disposeObserver();
    disposeContext();
    unregisterRouteTool?.();
    unregisterRouteTool = null;
  };
}

function readDefaultViteEnv(): Record<string, string | undefined> {
  try {
    const metaEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
    return metaEnv ?? {};
  } catch {
    return {};
  }
}

function resolveDefaultProjectId(explicit?: string, env?: Record<string, string | undefined>): string {
  if (explicit?.trim()) return explicit.trim();
  if (env?.VITE_SPOTLIGHT_PROJECT_ID?.trim()) return env.VITE_SPOTLIGHT_PROJECT_ID.trim();
  if (
    typeof __SPOTLIGHT_DEFAULT_PROJECT_ID__ === "string" &&
    __SPOTLIGHT_DEFAULT_PROJECT_ID__.trim()
  ) {
    return __SPOTLIGHT_DEFAULT_PROJECT_ID__.trim();
  }
  return "spotlight-app";
}

function resolveDefaultBuildId(explicit?: string, env?: Record<string, string | undefined>): string {
  if (explicit?.trim()) return explicit.trim();
  if (env?.VITE_BUILD_SHA?.trim()) return env.VITE_BUILD_SHA.trim();
  if (
    typeof __SPOTLIGHT_DEFAULT_BUILD_ID__ === "string" &&
    __SPOTLIGHT_DEFAULT_BUILD_ID__.trim()
  ) {
    return __SPOTLIGHT_DEFAULT_BUILD_ID__.trim();
  }
  return "development";
}

/**
 * L0–L3 unified zero-config initializer for Spotlight 1.1:
 *
 * ```ts
 * app.use(createSpotlight({ router }));
 * ```
 */
export function createSpotlight(
  rawOptions: CreateSpotlightOptions = {},
): {
  install(app: any): void;
  readonly scope: SpotlightScope;
  open(initialInput?: string): Promise<void>;
  close(): void;
  dispose(): void;
} {
  const options: CreateSpotlightOptions = { ...rawOptions };
  if (Array.isArray(options.plugins)) {
    for (const plugin of options.plugins) {
      plugin?.apply(options);
    }
  }

  const env = readDefaultViteEnv();
  const projectId = resolveDefaultProjectId(options.projectId, env);
  const serverUrl = (
    options.server ??
    options.serverUrl ??
    env.VITE_SPOTLIGHT_SERVER_URL ??
    "/spotlight-api"
  ).trim();
  const apiKey =
    options.apiKey?.trim() || env.VITE_SPOTLIGHT_API_KEY?.trim() || undefined;
  const frontendBuildId = resolveDefaultBuildId(options.frontendBuildId, env);

  const scope =
    options.scope ??
    createSpotlightScope({
      id: `app-${projectId}`,
      includeGlobalAutoDiscovered: options.isolateAutoDiscovered !== true,
    });

  const cleanupFns: Array<() => void> = [];

  const open = async (initialInput?: string) => {
    const ctrl = scope.runtime.shellController as
      | { open: (q?: string) => Promise<void> }
      | undefined;
    await ctrl?.open(initialInput);
  };

  const close = () => {
    const ctrl = scope.runtime.shellController as
      | { close: () => void }
      | undefined;
    ctrl?.close();
  };

  const dispose = () => {
    const ctrl = scope.runtime.shellController as
      | { dispose: () => void }
      | undefined;
    ctrl?.dispose();
    for (const fn of cleanupFns.splice(0).reverse()) {
      try {
        fn();
      } catch {
        // ignore cleanup errors
      }
    }
  };

  return {
    scope,
    open,
    close,
    dispose,
    install(app: any) {
      const resolveStaticTools = (): ClientTool<any, any>[] => {
        if (!options.tools) return [];
        if (typeof options.tools === "function") return options.tools();
        return normalizeActionEntries(options.tools);
      };

      const normalizedAuthToken = options.getAuthToken
        ? async () => (await options.getAuthToken!()) ?? undefined
        : undefined;

      SpotlightVue.install(app, {
        scope,
        environmentId: options.environmentId,
        tenantId: options.tenantId,
        skillVersion: options.skillVersion,
        legacyGlobalReadyWait: options.legacyGlobalReadyWait,
        quickActions: options.quickActions,
        isolateAutoDiscovered: options.isolateAutoDiscovered,
        pageReadyTimeoutMs: options.pageReadyTimeoutMs,
        projectId,
        serverUrl,
        apiKey,
        getAuthToken: normalizedAuthToken,
        tools: resolveStaticTools,
        resources: options.resources,
        skills: options.skills,
        getSkillsForRun: options.getSkillsForRun,
        getUiContext: options.context ?? options.getUiContext,
        getMemorySubjectId: options.getMemorySubjectId,
        approveTool: options.approveTool,
        frontendBuildId,
        uiPromptsFallback: options.uiPromptsFallback,
        quickPanelActions: options.quickPanelActions,
        getSuggestedQuestions: options.getSuggestedQuestions,
        mode: options.mode,
        activation: options.activation,
        enabled: options.enabled,
        avatarEnabled: options.avatarEnabled,
        avatar: options.avatar,
        voice: options.voice,
      });

      const resolvedRouter =
        options.router ??
        ((app?.config?.globalProperties as Record<string, unknown> | undefined)
          ?.$router as SpotlightRouterLike | undefined);

      if (resolvedRouter && typeof resolvedRouter.getRoutes === "function") {
        cleanupFns.push(
          installDynamicRouterIntegration(
            resolvedRouter,
            scope,
            options.pageReadyTimeoutMs ?? 5_000,
          ),
        );
      }

      const effectiveAdapters: SpotlightRuntimeAdapter[] = [
        ...(options.adapters ?? []),
      ];
      if (
        options.autoAdapters !== false &&
        !effectiveAdapters.some((a) => a.name === "element-plus")
      ) {
        effectiveAdapters.push(
          elementPlusAdapter({ onlyWhenPresent: true }),
        );
      }

      for (const adapter of effectiveAdapters) {
        const adapterCleanup = adapter.setup({
          app: app as App,
          scope,
          router: resolvedRouter,
        });
        if (typeof adapterCleanup === "function") {
          cleanupFns.push(adapterCleanup);
        }
      }

      if (typeof app?.onUnmount === "function") {
        app.onUnmount(() => {
          dispose();
        });
      }
    },
  };
}
