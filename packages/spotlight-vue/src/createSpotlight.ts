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
import type { SpotlightConfig, SpotlightQuickPanelActions } from "./config.js";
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

export interface CreateSpotlightOptions {
  /** Project identifier matching Spotlight Server's `projectId`. */
  projectId: string;
  /** Spotlight Server base URL (e.g. `"/spotlight-api"` or `"http://localhost:8787"`). */
  server?: string;
  /** Alias for `server` (backward compatible with `SpotlightConfig`). */
  serverUrl?: string;
  /** Optional static API key (for dev / internal proxies). */
  apiKey?: string;
  /** Optional dynamic bearer JWT / auth token provider. */
  getAuthToken?: () => string | null | undefined | Promise<string | null | undefined>;
  /** Optional Vue Router 4 instance for L0 zero-code dynamic route discovery & navigation. */
  router?: SpotlightRouterLike;
  /** Optional Pinia instance (accepted for symmetry / store initialization order). */
  pinia?: unknown;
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
}

const instrumentedRouters = new WeakMap<SpotlightRouterLike, RouterObserverBucket>();

function observeRouterMutations(
  router: SpotlightRouterLike,
  onMutated: () => void,
): () => void {
  let bucket = instrumentedRouters.get(router);
  if (!bucket) {
    bucket = { listeners: new Set() };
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
    bucket?.listeners.delete(onMutated);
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

/**
 * L0–L3 unified initializer for Spotlight 1.0:
 *
 * ```ts
 * app.use(createSpotlight({
 *   projectId: "my-app",
 *   server: "/spotlight-api",
 *   router,
 * }));
 * ```
 */
export function createSpotlight(
  options: CreateSpotlightOptions,
): { install(app: any): void; readonly scope: SpotlightScope } {
  const serverUrl = (options.server ?? options.serverUrl ?? "").trim();
  if (!serverUrl) {
    throw new Error(
      "createSpotlight: `server` (or `serverUrl`) is required, e.g. '/spotlight-api'",
    );
  }

  const scope =
    options.scope ??
    createSpotlightScope({
      id: `app-${options.projectId}`,
      includeGlobalAutoDiscovered: options.isolateAutoDiscovered !== true,
    });

  return {
    scope,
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
        isolateAutoDiscovered: options.isolateAutoDiscovered,
        pageReadyTimeoutMs: options.pageReadyTimeoutMs,
        projectId: options.projectId,
        serverUrl,
        apiKey: options.apiKey,
        getAuthToken: normalizedAuthToken,
        tools: resolveStaticTools,
        resources: options.resources,
        skills: options.skills,
        getSkillsForRun: options.getSkillsForRun,
        getUiContext: options.context ?? options.getUiContext,
        getMemorySubjectId: options.getMemorySubjectId,
        approveTool: options.approveTool,
        frontendBuildId: options.frontendBuildId,
        uiPromptsFallback: options.uiPromptsFallback,
        quickPanelActions: options.quickPanelActions,
        getSuggestedQuestions: options.getSuggestedQuestions,
        enabled: options.enabled,
        avatarEnabled: options.avatarEnabled,
        avatar: options.avatar,
        voice: options.voice,
      });

      if (options.router) {
        installDynamicRouterIntegration(
          options.router,
          scope,
          options.pageReadyTimeoutMs ?? 5_000,
        );
      }

      if (Array.isArray(options.adapters)) {
        for (const adapter of options.adapters) {
          adapter.setup({
            app: app as App,
            scope,
            router: options.router,
          });
        }
      }
    },
  };
}
