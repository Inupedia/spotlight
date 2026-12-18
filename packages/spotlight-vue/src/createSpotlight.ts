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
  registerDynamicContextSlice,
  registerDynamicTools,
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
  afterEach?(guard: () => void): () => void;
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
  /** Optional Vue Router 4 instance for L0 zero-code route discovery & navigation. */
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

function buildRouterAutoNavigation(router: SpotlightRouterLike): {
  tool: ClientTool<any, any> | null;
  disposeContext: () => void;
} {
  const routes = router
    .getRoutes()
    .filter(
      (r) =>
        Boolean(r.path) &&
        !r.path.includes(":") &&
        !r.path.includes("*") &&
        r.meta?.spotlight !== false,
    );

  const disposeContext = registerDynamicContextSlice("route", () => {
    const current = router.currentRoute?.value;
    if (!current) return undefined;
    const title =
      typeof current.meta?.title === "string" ? current.meta.title : undefined;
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
  });

  const routeCatalog = routes.map((r) => {
    const title =
      typeof r.meta?.title === "string"
        ? r.meta.title
        : r.name
          ? String(r.name)
          : r.path;
    return { path: r.path, title };
  });
  const pathList = Array.from(new Set(routeCatalog.map((r) => r.path)));
  if (pathList.length <= 1) {
    return { tool: null, disposeContext };
  }
  const summaryLines = routeCatalog
    .slice(0, 30)
    .map((r) => `${r.path} (${r.title})`)
    .join("、");

  const tool = defineTool({
    name: "navigateToRoute",
    description: `跳转到应用内指定路由页面。可用页面：${summaryLines}`,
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
            ...(pathList.length <= 40 ? { enum: pathList } : {}),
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
      await router.push(targetPath);
      const matched = routeCatalog.find((r) => r.path === targetPath);
      return {
        ok: true,
        path: router.currentRoute?.value?.path ?? targetPath,
        ...(matched?.title ? { title: matched.title } : {}),
      };
    },
  });

  return { tool, disposeContext };
}

/**
 * L0–L3 unified 5-line initializer for Spotlight 1.0:
 *
 * ```ts
 * app.use(createSpotlight({
 *   router,
 *   pinia,
 *   server: "/spotlight-api",
 *   projectId: "my-app",
 * }));
 * ```
 */
export function createSpotlight(
  options: CreateSpotlightOptions,
): { install(app: any): void } {
  const serverUrl = (options.server ?? options.serverUrl ?? "").trim();
  if (!serverUrl) {
    throw new Error(
      "createSpotlight: `server` (or `serverUrl`) is required, e.g. '/spotlight-api'",
    );
  }

  return {
    install(app: any) {
      if (options.router) {
        const { tool } = buildRouterAutoNavigation(options.router);
        if (tool) {
          registerDynamicTools([tool]);
        }
      }

      const resolveStaticTools = (): ClientTool<any, any>[] => {
        if (!options.tools) return [];
        if (typeof options.tools === "function") return options.tools();
        return normalizeActionEntries(options.tools);
      };

      const normalizedAuthToken = options.getAuthToken
        ? async () => (await options.getAuthToken!()) ?? undefined
        : undefined;

      SpotlightVue.install(app, {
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
    },
  };
}
