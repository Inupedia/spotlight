import {
  createCollectionResourceProvider,
  createSpotlightAppClient,
  createSpotlightScope,
  normalizeActionEntries,
  type ClientTool,
  type CreateCollectionResourceOptions,
  type SpotlightActionEntry,
  type SpotlightActionGroupOptions,
  type SpotlightAppClient,
  type SpotlightReadySource,
  type SpotlightResourceProvider,
  type SpotlightRunOptions,
  type SpotlightRunResult,
  type SpotlightScope,
} from "@inupedia/spotlight-client/core";
import {
  antDesignAdapter,
  inspectSemanticDom,
  isGatedActionButton,
  semanticHtmlAdapter,
  type SemanticDomAdapterOptions,
  type SpotlightFrameworkNeutralAdapter,
} from "@inupedia/spotlight-client/adapters";
import type { SpotlightUiController } from "@inupedia/spotlight-client/ui";
import type {
  AgentUiContext,
  SpotlightSkill,
  SpotlightTurnEvent,
  SpotlightUserQuestionAnswerEntry,
  SpotlightUserQuestionItem,
} from "@inupedia/spotlight-protocol";

export type VanillaActivationMode = "on-demand" | "eager";
export type VanillaUiMode = "lite" | "headless";

export interface MountSpotlightOptions {
  /** Application DOM root element (confines DOM adapters and multi-instance isolation). */
  root?: HTMLElement | null;
  projectId: string;
  serverUrl?: string;
  apiKey?: string;
  getAuthToken?: () => string | undefined | Promise<string | undefined>;
  environmentId?: string;
  tenantId?: string;
  subjectId?: string | (() => string | undefined);
  frontendBuildId?: string;
  skillVersion?: string;
  activation?: VanillaActivationMode;
  mode?: VanillaUiMode;
  /** Optional custom framework/DOM flush callback invoked after tool execution. */
  flush?: () => void | Promise<void>;
  /** Isolate from global auto-discovered tools (defaults to true for multi-instance safety). */
  isolateAutoDiscovered?: boolean;
  /** Initial explicit tools (with explicit schemas for non-Vite apps). */
  tools?:
    | Record<string, SpotlightActionEntry>
    | readonly ClientTool[]
    | (() => readonly ClientTool[]);
  resources?:
    | readonly SpotlightResourceProvider[]
    | (() => readonly SpotlightResourceProvider[]);
  skills?: readonly SpotlightSkill[] | (() => readonly SpotlightSkill[]);
  context?: () => AgentUiContext | undefined;
  adapters?: readonly SpotlightFrameworkNeutralAdapter[];
  /** Auto-attach `semanticHtmlAdapter({ root })` when `root` is provided (default: true). */
  autoAdapters?: boolean;
  approveTool?: (request: {
    turnId: string;
    name: string;
    displayName: string;
    input: Record<string, unknown>;
    reason?: string;
  }) => boolean | Promise<boolean>;
  answerQuestion?: (request: {
    turnId: string;
    item: SpotlightUserQuestionItem;
  }) => Promise<SpotlightUserQuestionAnswerEntry[]>;
  placeholder?: string;
  title?: string;
}

export type SpotlightEventName = "open" | "close" | "turn.event" | "dispose";

export interface VanillaSpotlightInstance {
  readonly scope: SpotlightScope;
  readonly client: SpotlightAppClient;
  readonly isOpen: boolean;
  readonly isDisposed: boolean;
  open(initialInput?: string): Promise<void>;
  close(): void;
  dispose(): void;
  register(
    actions: Record<string, SpotlightActionEntry> | readonly ClientTool[],
    options?: SpotlightActionGroupOptions,
  ): () => void;
  registerResource<TItem extends Record<string, unknown>>(
    name: string,
    getItems: () => readonly TItem[],
    options: Omit<CreateCollectionResourceOptions<TItem>, "name" | "getItems"> & {
      enabled?: () => boolean;
      requiresReady?: string | string[];
    },
  ): () => void;
  registerContext(
    key: string,
    getter: () => unknown,
    options?: { enabled?: () => boolean },
  ): () => void;
  registerReady(
    name: string,
    source: SpotlightReadySource,
    options?: { timeoutMs?: number; enabled?: () => boolean },
  ): () => void;
  run(input: string, options?: SpotlightRunOptions): Promise<SpotlightRunResult>;
  on(event: SpotlightEventName, listener: (payload?: unknown) => void): () => void;
}

/**
 * Framework-free Vanilla JS Spotlight entry (`@inupedia/spotlight/vanilla`).
 * Zero Vue, zero React, zero Pinia, zero YAML parser.
 */
export function mountSpotlight(
  options: MountSpotlightOptions,
): VanillaSpotlightInstance {
  const activation = options.activation ?? "on-demand";
  const mode = options.mode ?? "lite";
  const scope = createSpotlightScope({
    id: `vanilla-${options.projectId}-${Math.random().toString(36).slice(2, 8)}`,
    includeGlobalAutoDiscovered: options.isolateAutoDiscovered === false,
    flush: options.flush,
  });

  const listeners = new Map<SpotlightEventName, Set<(payload?: unknown) => void>>();
  const emit = (event: SpotlightEventName, payload?: unknown) => {
    for (const fn of listeners.get(event) ?? []) {
      try {
        fn(payload);
      } catch {
        // ignore listener errors
      }
    }
  };

  let disposed = false;
  let uiController: SpotlightUiController | null = null;
  let uiLoadPromise: Promise<SpotlightUiController | null> | null = null;
  let activeThreadId: string | undefined;
  const activeAborts = new Set<AbortController>();
  const cleanupFns: Array<() => void> = [];

  const resolveStaticTools = (): readonly ClientTool[] => {
    if (!options.tools) return [];
    if (typeof options.tools === "function") return options.tools();
    return normalizeActionEntries(options.tools);
  };

  const client = createSpotlightAppClient({
    projectId: options.projectId,
    serverUrl: options.serverUrl ?? "/spotlight-api",
    apiKey: options.apiKey,
    getAuthToken: options.getAuthToken,
    environmentId: options.environmentId,
    tenantId: options.tenantId,
    subjectId: options.subjectId,
    frontendBuildId: options.frontendBuildId ?? "development",
    skillVersion: options.skillVersion,
    instanceId: scope.id,
    scope,
    activeToolRefs: true,
    tools: resolveStaticTools,
    resources: options.resources,
    skills: () => {
      const configured =
        typeof options.skills === "function"
          ? options.skills()
          : (options.skills ?? []);
      return [...configured, ...scope.dynamicSkills.values()];
    },
    getUiContext: options.context,
    clientInfo: {
      name: "@inupedia/spotlight/vanilla",
      version: "1.2.0",
    },
    approveTool: async ({ turnId, item, reason }) => {
      if (options.approveTool) {
        return Boolean(
          await options.approveTool({
            turnId,
            name: item.tool,
            displayName: item.displayName,
            input: item.arguments,
            reason,
          }),
        );
      }
      if (uiController) {
        return uiController.requestApproval({
          name: item.tool,
          displayName: item.displayName,
          input: item.arguments,
          reason,
        });
      }
      // Fail-closed in headless mode when no approval callback is supplied!
      return false;
    },
    answerQuestion: async ({ turnId, item }) => {
      if (options.answerQuestion) {
        return options.answerQuestion({ turnId, item });
      }
      if (uiController) {
        return uiController.requestUserQuestion(item);
      }
      return [];
    },
  });

  const effectiveAdapters: SpotlightFrameworkNeutralAdapter[] = [
    ...(options.adapters ?? []),
  ];
  if (
    options.autoAdapters !== false &&
    options.root &&
    !effectiveAdapters.some((a) => a.name === "semantic-html")
  ) {
    effectiveAdapters.push(semanticHtmlAdapter({ root: options.root }));
  }
  for (const adapter of effectiveAdapters) {
    cleanupFns.push(adapter.setup({ scope }));
  }

  const runTurn = async (
    input: string,
    runOptions: SpotlightRunOptions = {},
  ): Promise<SpotlightRunResult> => {
    if (disposed) {
      throw new Error("Spotlight instance has been disposed.");
    }
    const ctrl = new AbortController();
    activeAborts.add(ctrl);
    const onExternalAbort = () => ctrl.abort();
    runOptions.signal?.addEventListener("abort", onExternalAbort, { once: true });
    try {
      const result = await client.run(input, {
        ...runOptions,
        threadId: runOptions.threadId ?? activeThreadId,
        signal: ctrl.signal,
        onEvent: (ev) => {
          uiController?.pushEvent(ev);
          emit("turn.event", ev);
          runOptions.onEvent?.(ev);
        },
      });
      activeThreadId = result.thread.id;
      return result;
    } finally {
      activeAborts.delete(ctrl);
      runOptions.signal?.removeEventListener("abort", onExternalAbort);
    }
  };

  const ensureUiLoaded = async (): Promise<SpotlightUiController | null> => {
    if (disposed || mode === "headless" || typeof document === "undefined") {
      return null;
    }
    if (uiController) return uiController;
    if (uiLoadPromise) return uiLoadPromise;

    uiLoadPromise = (async () => {
      try {
        const { mountSpotlightUi } = await import("@inupedia/spotlight-client/ui");
        if (disposed) return null;
        uiController = mountSpotlightUi({
          instanceId: scope.id,
          placeholder: options.placeholder,
          title: options.title,
          onSubmit: async (query, signal) => {
            await runTurn(query, { signal });
          },
          onClose: () => emit("close"),
        });
        return uiController;
      } catch (error) {
        // Retryable on failure
        uiLoadPromise = null;
        throw error;
      }
    })();

    return uiLoadPromise;
  };

  const open = async (initialInput?: string): Promise<void> => {
    if (disposed || mode === "headless") return;
    const ui = await ensureUiLoaded();
    if (disposed || !ui) return;
    ui.open(initialInput);
    emit("open");
  };

  const close = (): void => {
    uiController?.close();
  };

  let keydownHandler: ((e: KeyboardEvent) => void) | null = null;
  if (mode !== "headless" && typeof window !== "undefined") {
    keydownHandler = (e: KeyboardEvent) => {
      if (disposed) return;
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (uiController?.isOpen) {
          close();
        } else {
          void open().catch(() => {});
        }
      }
    };
    window.addEventListener("keydown", keydownHandler);
    cleanupFns.push(() => {
      if (keydownHandler) {
        window.removeEventListener("keydown", keydownHandler);
        keydownHandler = null;
      }
    });

    if (activation === "eager") {
      void ensureUiLoaded().catch(() => {});
    }
  }

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const ctrl of activeAborts) {
      ctrl.abort();
    }
    activeAborts.clear();
    uiController?.dispose();
    uiController = null;
    uiLoadPromise = null;
    for (const fn of cleanupFns.splice(0).reverse()) {
      try {
        fn();
      } catch {
        // ignore cleanup errors
      }
    }
    scope.reset();
    emit("dispose");
    listeners.clear();
  };

  return {
    scope,
    client,
    get isOpen() {
      return uiController?.isOpen === true;
    },
    get isDisposed() {
      return disposed;
    },
    open,
    close,
    dispose,
    register(actions, regOptions) {
      const disposer = scope.registerActionGroup(actions, regOptions);
      cleanupFns.push(disposer);
      return () => {
        disposer();
        const idx = cleanupFns.indexOf(disposer);
        if (idx >= 0) cleanupFns.splice(idx, 1);
      };
    },
    registerResource(name, getItems, resOptions) {
      const { enabled, requiresReady, ...collectionOpts } = resOptions;
      const provider = createCollectionResourceProvider({
        ...collectionOpts,
        name,
        getItems,
      });
      const disposer = scope.registerTools(provider.tools, {
        enabled,
        requiresReady,
      });
      cleanupFns.push(disposer);
      return () => {
        disposer();
        const idx = cleanupFns.indexOf(disposer);
        if (idx >= 0) cleanupFns.splice(idx, 1);
      };
    },
    registerContext(key, getter, ctxOptions) {
      const disposer = scope.registerContextSlice(key, getter, ctxOptions);
      cleanupFns.push(disposer);
      return () => {
        disposer();
        const idx = cleanupFns.indexOf(disposer);
        if (idx >= 0) cleanupFns.splice(idx, 1);
      };
    },
    registerReady(name, source, readyOptions) {
      const disposer = scope.registerReadySource(name, source, readyOptions);
      cleanupFns.push(disposer);
      return () => {
        disposer();
        const idx = cleanupFns.indexOf(disposer);
        if (idx >= 0) cleanupFns.splice(idx, 1);
      };
    },
    run: runTurn,
    on(event, listener) {
      const bucket = listeners.get(event) ?? new Set();
      bucket.add(listener);
      listeners.set(event, bucket);
      return () => {
        bucket.delete(listener);
      };
    },
  };
}

export {
  antDesignAdapter,
  inspectSemanticDom,
  isGatedActionButton,
  semanticHtmlAdapter,
  type SemanticDomAdapterOptions,
  type SpotlightFrameworkNeutralAdapter,
};
