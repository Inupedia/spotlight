import { createVNode, render, type App } from "vue";
import {
  SPOTLIGHT_AVATAR_CONFIG_KEY,
  type SpotlightAvatarConfig,
} from "./avatar/config.js";
import type {
  SpotlightActivationMode,
  SpotlightUiMode,
  SpotlightVuePluginOptions,
} from "./config.js";
import type { SpotlightVoiceConfig } from "@inupedia/spotlight-protocol";
import { SPOTLIGHT_VOICE_CONFIG_KEY } from "./avatar/voice/config.js";
import type { SpotlightScope } from "./runtime/dynamicScope.js";

const mountedShellContainers = new Set<HTMLElement>();
const activeControllers = new Set<SpotlightShellController>();

export interface SpotlightShellController {
  open(initialInput?: string): Promise<void>;
  close(): void;
  dispose(): void;
  readonly isMounted: boolean;
}

export function resolveSpotlightUiMode(
  options: SpotlightVuePluginOptions,
): SpotlightUiMode {
  if (options.enabled === false || options.mode === "headless") {
    return "headless";
  }
  if (options.mode === "full") return "full";
  if (options.mode === "lite") return "lite";
  if (options.avatarEnabled === true || options.voice?.enabled === true) {
    return "full";
  }
  return "lite";
}

export function resolveSpotlightActivationMode(
  options: SpotlightVuePluginOptions,
): SpotlightActivationMode {
  return options.activation ?? "eager";
}

export function mountSpotlightShell(
  app: App,
  options: SpotlightVuePluginOptions,
  scope?: SpotlightScope,
): SpotlightShellController {
  const uiMode = resolveSpotlightUiMode(options);
  const activation = resolveSpotlightActivationMode(options);

  let disposed = false;
  let mounted = false;
  let container: HTMLElement | null = null;
  let loadPromise: Promise<void> | null = null;
  let keydownHandler: ((event: KeyboardEvent) => void) | null = null;

  const avatarConfig: SpotlightAvatarConfig = {
    ...(options.avatar ?? {}),
  };
  app.provide(SPOTLIGHT_AVATAR_CONFIG_KEY, avatarConfig);
  const voiceConfig: SpotlightVoiceConfig = { ...(options.voice ?? {}) };
  app.provide(SPOTLIGHT_VOICE_CONFIG_KEY, voiceConfig);

  const ensureMounted = async (): Promise<void> => {
    if (disposed || uiMode === "headless" || typeof document === "undefined") {
      return;
    }
    if (mounted) return;
    if (loadPromise) {
      await loadPromise;
      return;
    }

    loadPromise = (async () => {
      try {
        const mod =
          uiMode === "lite"
            ? await import("./components/SpotlightRoot.vue")
            : await import("./components/SpotlightShell.vue");
        if (disposed) return;

        container = document.createElement("div");
        container.id = scope
          ? `inupedia-spotlight-root-${scope.id}`
          : "inupedia-spotlight-root";
        container.dataset.spotlightRoot = scope?.id ?? "default";
        container.dataset.spotlightMode = uiMode;
        document.body.appendChild(container);
        mountedShellContainers.add(container);
        if (scope) {
          scope.runtime.shellContainer = container;
          scope.runtime.uiMode = uiMode;
        }

        const vnode =
          uiMode === "lite"
            ? createVNode(mod.default, {
                deckKicker: avatarConfig.deckKicker?.trim() || "SPOTLIGHT",
              })
            : createVNode(mod.default, {
                avatarEnabled: options.avatarEnabled === true,
              });
        vnode.appContext = app._context;
        render(vnode, container);
        mounted = true;

        // Remove bootstrap on-demand shortcut listener once shell's own shortcut handler is active
        if (keydownHandler && typeof window !== "undefined") {
          window.removeEventListener("keydown", keydownHandler, true);
          keydownHandler = null;
        }
      } catch (error) {
        // Allow retry on subsequent open() / hotkey press
        loadPromise = null;
        throw error;
      }
    })();

    await loadPromise;
  };

  const open = async (initialInput?: string): Promise<void> => {
    if (disposed || uiMode === "headless") return;
    await ensureMounted();
    if (disposed) return;
    const { useSpotlightStore } = await import("./store/spotlightStore.js");
    const store = useSpotlightStore();
    store.open();
    if (typeof initialInput === "string" && initialInput.length > 0) {
      store.prompt = initialInput;
    }
  };

  const close = (): void => {
    if (!mounted) return;
    void import("./store/spotlightStore.js")
      .then(({ useSpotlightStore }) => {
        useSpotlightStore().close();
      })
      .catch(() => {});
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    activeControllers.delete(controller);
    if (keydownHandler && typeof window !== "undefined") {
      window.removeEventListener("keydown", keydownHandler, true);
      keydownHandler = null;
    }
    if (container) {
      render(null, container);
      container.remove();
      mountedShellContainers.delete(container);
      container = null;
    }
    mounted = false;
    loadPromise = null;
    if (scope) {
      delete scope.runtime.shellContainer;
      delete scope.runtime.shellController;
    }
  };

  const controller: SpotlightShellController = {
    open,
    close,
    dispose,
    get isMounted() {
      return mounted;
    },
  };

  if (scope) {
    scope.runtime.shellController = controller;
  }
  activeControllers.add(controller);

  if (uiMode !== "headless" && typeof window !== "undefined") {
    if (activation === "on-demand") {
      keydownHandler = (event: KeyboardEvent) => {
        if (disposed) return;
        const isTrigger =
          (event.metaKey || event.ctrlKey) &&
          !event.altKey &&
          event.key.toLowerCase() === "k";
        if (!isTrigger) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        void open().catch(() => {
          // Retryable on next hotkey or programmatic open()
        });
      };
      window.addEventListener("keydown", keydownHandler, true);
    } else {
      void ensureMounted();
    }
  }

  return controller;
}

export function unmountSpotlightShellForScope(scope?: SpotlightScope): void {
  const controller = scope?.runtime.shellController as
    | SpotlightShellController
    | undefined;
  if (controller) {
    controller.dispose();
    return;
  }
  const container = scope?.runtime.shellContainer as
    | HTMLElement
    | null
    | undefined;
  if (!container) return;
  render(null, container);
  container.remove();
  mountedShellContainers.delete(container);
  if (scope) {
    delete scope.runtime.shellContainer;
  }
}

export function unmountSpotlightShellForTests(): void {
  for (const ctrl of [...activeControllers]) {
    ctrl.dispose();
  }
  activeControllers.clear();
  for (const container of [...mountedShellContainers]) {
    render(null, container);
    container.remove();
  }
  mountedShellContainers.clear();
}
