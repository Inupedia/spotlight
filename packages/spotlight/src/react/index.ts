import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useRef,
  type ReactNode,
} from "react";
import {
  defineTool,
  type ClientTool,
  type CreateCollectionResourceOptions,
  type SpotlightActionEntry,
  type SpotlightActionGroupOptions,
  type SpotlightReadySource,
} from "@inupedia/spotlight-client/core";
import {
  antDesignAdapter,
  inspectSemanticDom,
  isGatedActionButton,
  semanticHtmlAdapter,
  type SemanticDomAdapterOptions,
  type SpotlightFrameworkNeutralAdapter,
} from "@inupedia/spotlight-client/adapters";
import {
  mountSpotlight,
  type MountSpotlightOptions,
  type VanillaSpotlightInstance,
} from "../vanilla/index.js";

const SpotlightReactContext = createContext<VanillaSpotlightInstance | null>(
  null,
);

export interface SpotlightReactRouterLike {
  /** Current location pathname (e.g. from `useLocation().pathname`). */
  getPath: () => string;
  /** Navigable routes list (path + optional title). */
  getRoutes: () => Array<{ path: string; title?: string }>;
  /** Navigation function (e.g. `navigate(path)` from `useNavigate()`). */
  navigate: (path: string) => void | Promise<void>;
}

/**
 * React Router L0 adapter (`reactRouterAdapter`) compatible with React Router v6/v7
 * without forcing a hard peer dependency on `react-router-dom`.
 */
export function reactRouterAdapter(
  router: SpotlightReactRouterLike,
): SpotlightFrameworkNeutralAdapter {
  return {
    name: "react-router",
    setup({ scope }) {
      const disposeCtx = scope.registerContextSlice("route", () => ({
        path: router.getPath(),
      }));
      const routes = router
        .getRoutes()
        .filter((r) => r.path && !r.path.includes(":") && !r.path.includes("*"));
      const paths = routes.map((r) => r.path);
      const summary = routes
        .slice(0, 40)
        .map((r) => (r.title ? `${r.path} (${r.title})` : r.path))
        .join("、");
      const tool = defineTool({
        name: "navigateToRoute",
        description: `跳转到 React 应用内的已授权页面。可用页面：${summary || "/"}`,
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
                ...(paths.length > 0 && paths.length <= 60 ? { enum: paths } : {}),
                description: "目标路由路径",
              },
            },
            required: ["path"],
            additionalProperties: false,
          },
        },
        handler: async ({ path }: { path: string }) => {
          const allowed = router.getRoutes().some((r) => r.path === path);
          if (!allowed) {
            return { ok: false, error: `目标页面不可访问或未授权：${path}` };
          }
          await router.navigate(path);
          await scope.flush();
          return { ok: true, path: router.getPath() };
        },
      });
      const disposeTool = paths.length > 0 ? scope.registerTools([tool]) : () => {};
      return () => {
        disposeTool();
        disposeCtx();
      };
    },
  };
}

export interface SpotlightProviderProps
  extends Omit<MountSpotlightOptions, "projectId" | "root"> {
  projectId?: string;
  /** Optional explicit DOM root for multi-app isolation (auto-detected from provider container when omitted). */
  root?: HTMLElement | null;
  /** Optional React Router bridge for L0 route awareness & navigation. */
  router?: SpotlightReactRouterLike;
  children?: ReactNode;
}

declare const __SPOTLIGHT_DEFAULT_PROJECT_ID__: string | undefined;
declare const __SPOTLIGHT_DEFAULT_BUILD_ID__: string | undefined;

function resolveReactProjectId(explicit?: string): string {
  if (explicit?.trim()) return explicit.trim();
  if (
    typeof __SPOTLIGHT_DEFAULT_PROJECT_ID__ === "string" &&
    __SPOTLIGHT_DEFAULT_PROJECT_ID__.trim()
  ) {
    return __SPOTLIGHT_DEFAULT_PROJECT_ID__.trim();
  }
  return "spotlight-app";
}

function resolveReactBuildId(explicit?: string): string {
  if (explicit?.trim()) return explicit.trim();
  if (
    typeof __SPOTLIGHT_DEFAULT_BUILD_ID__ === "string" &&
    __SPOTLIGHT_DEFAULT_BUILD_ID__.trim()
  ) {
    return __SPOTLIGHT_DEFAULT_BUILD_ID__.trim();
  }
  return "development";
}

/**
 * React 18/19 `<SpotlightProvider>` (`@inupedia/spotlight/react`).
 * Zero Vue dependency; safe under React `<StrictMode>` double-mount/unmount cycles.
 */
export function SpotlightProvider(props: SpotlightProviderProps): ReactNode {
  const {
    children,
    projectId,
    frontendBuildId,
    router,
    adapters,
    autoAdapters = true,
    root,
    ...rest
  } = props;

  const instanceRef = useRef<VanillaSpotlightInstance | null>(null);
  if (!instanceRef.current) {
    instanceRef.current = mountSpotlight({
      ...rest,
      root: root ?? undefined,
      projectId: resolveReactProjectId(projectId),
      frontendBuildId: resolveReactBuildId(frontendBuildId),
      adapters: [],
      autoAdapters: false,
    });
  }

  useEffect(() => {
    const current = instanceRef.current;
    if (!current) return;
    const providerCleanups: Array<() => void> = [];
    const effectiveAdapters: SpotlightFrameworkNeutralAdapter[] = [
      ...(adapters ?? []),
    ];
    if (router) {
      effectiveAdapters.push(reactRouterAdapter(router));
    }
    if (
      autoAdapters &&
      !effectiveAdapters.some((a) => a.name === "ant-design")
    ) {
      effectiveAdapters.push(
        antDesignAdapter({ root: root ?? undefined, onlyWhenPresent: true }),
      );
    }
    for (const adapter of effectiveAdapters) {
      providerCleanups.push(adapter.setup({ scope: current.scope }));
    }
    return () => {
      for (const cleanup of providerCleanups.reverse()) {
        cleanup();
      }
      current.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [router, autoAdapters, root]);

  return createElement(
    SpotlightReactContext.Provider,
    { value: instanceRef.current },
    children,
  );
}

export function useSpotlightController(): VanillaSpotlightInstance {
  const ctx = useContext(SpotlightReactContext);
  if (!ctx) {
    throw new Error(
      "useSpotlightController must be called inside <SpotlightProvider>.",
    );
  }
  return ctx;
}

export interface UseReactSpotlightOptions extends SpotlightActionGroupOptions {
  /** Optional dependency list; defaults to re-syncing cleanly when options change. */
  deps?: readonly unknown[];
}

/**
 * React Hook matching Vue `useSpotlight(actions, options)` 1:1.
 * First parameter is ALWAYS the action table so a tool named `"actions"` never collides.
 * Strictly cleans up on unmount and React StrictMode remounts without duplicate registrations.
 */
export function useSpotlight(
  actions: Record<string, SpotlightActionEntry> | readonly ClientTool[],
  options: UseReactSpotlightOptions = {},
): void {
  const instance = useContext(SpotlightReactContext);
  const actionsRef = useRef(actions);
  const optionsRef = useRef(options);
  actionsRef.current = actions;
  optionsRef.current = options;

  useEffect(() => {
    if (!instance || instance.isDisposed) return;
    const { deps: _deps, ...groupOpts } = optionsRef.current;
    const dispose = instance.register(actionsRef.current, groupOpts);
    return () => {
      dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instance, ...(options.deps ?? [])]);
}

export function useSpotlightContext(
  key: string,
  getter: () => unknown,
  options?: { enabled?: () => boolean },
): void {
  const instance = useContext(SpotlightReactContext);
  const getterRef = useRef(getter);
  const enabledRef = useRef(options?.enabled);
  getterRef.current = getter;
  enabledRef.current = options?.enabled;

  useEffect(() => {
    if (!instance || instance.isDisposed) return;
    return instance.registerContext(key, () => getterRef.current(), {
      enabled: enabledRef.current ? () => Boolean(enabledRef.current!()) : undefined,
    });
  }, [instance, key]);
}

export function useSpotlightReady(
  name: string,
  source: SpotlightReadySource,
  options?: { timeoutMs?: number; enabled?: () => boolean },
): void {
  const instance = useContext(SpotlightReactContext);
  const sourceRef = useRef(source);
  sourceRef.current = source;

  useEffect(() => {
    if (!instance || instance.isDisposed) return;
    const wrapped: SpotlightReadySource =
      typeof sourceRef.current === "function"
        ? () => (sourceRef.current as () => boolean | Promise<boolean>)()
        : sourceRef.current;
    return instance.registerReady(name, wrapped, options);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instance, name]);
}

export function useSpotlightResource<TItem extends Record<string, unknown>>(
  name: string,
  itemsOrGetter: readonly TItem[] | (() => readonly TItem[]),
  options: Omit<CreateCollectionResourceOptions<TItem>, "name" | "getItems"> & {
    enabled?: () => boolean;
    requiresReady?: string | string[];
  },
): void {
  const instance = useContext(SpotlightReactContext);
  const itemsRef = useRef(itemsOrGetter);
  const optionsRef = useRef(options);
  itemsRef.current = itemsOrGetter;
  optionsRef.current = options;

  useEffect(() => {
    if (!instance || instance.isDisposed) return;
    return instance.registerResource(
      name,
      () =>
        typeof itemsRef.current === "function"
          ? itemsRef.current()
          : itemsRef.current,
      optionsRef.current,
    );
  }, [instance, name]);
}

export {
  antDesignAdapter,
  inspectSemanticDom,
  isGatedActionButton,
  semanticHtmlAdapter,
  type SemanticDomAdapterOptions,
  type SpotlightFrameworkNeutralAdapter,
};
