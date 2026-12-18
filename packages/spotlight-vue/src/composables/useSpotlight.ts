import {
  getCurrentInstance,
  isRef,
  onActivated,
  onDeactivated,
  onMounted,
  onUnmounted,
  watch,
  type Ref,
} from "vue";
import {
  normalizeActionEntries,
  type ClientTool,
  type SpotlightActionEntry,
} from "@inupedia/spotlight-client";
import {
  registerDynamicTools,
  resolveCurrentSpotlightScope,
  type SpotlightScope,
} from "../runtime/dynamicScope.js";

export interface UseSpotlightOptions {
  /**
   * Optional reactive condition controlling whether these tools are currently
   * mounted in the agent's active tool scope (e.g. `() => dialogVisible.value`
   * or `() => sceneStore.level === 3`).
   */
  enabled?: boolean | Ref<boolean> | (() => boolean);
  /** Optional explicit SpotlightScope override for multi-instance hosts. */
  scope?: SpotlightScope;
}

function readEnabled(
  enabled: UseSpotlightOptions["enabled"],
): boolean {
  if (enabled === undefined) return true;
  if (typeof enabled === "function") return Boolean(enabled());
  if (isRef(enabled)) return Boolean(enabled.value);
  return Boolean(enabled);
}

/**
 * Register component-scoped or state-scoped browser tools into Spotlight.
 *
 * - Inside a Vue component: tools automatically mount on `onMounted` / `onActivated`
 *   and unmount on `onDeactivated` / `onUnmounted` (full `<KeepAlive>` support).
 * - With `options.enabled`: tools dynamically appear/disappear synchronously whenever
 *   the reactive predicate flips, so multi-step DSH turns immediately discover newly
 *   unlocked sub-scene or dialog tools on the very next step.
 */
export function useSpotlight(
  actions: Record<string, SpotlightActionEntry> | readonly ClientTool<any, any>[],
  options: UseSpotlightOptions = {},
): () => void {
  const tools = normalizeActionEntries(actions);
  const instance = getCurrentInstance();
  const scope = resolveCurrentSpotlightScope(options.scope);

  let unregister: (() => void) | null = null;
  let componentActive = !instance;

  const syncRegistration = () => {
    const shouldMount = componentActive && readEnabled(options.enabled);
    if (shouldMount && !unregister) {
      unregister = registerDynamicTools(tools, scope);
    } else if (!shouldMount && unregister) {
      unregister();
      unregister = null;
    }
  };

  const stopWatch =
    options.enabled !== undefined
      ? watch(
          () => readEnabled(options.enabled),
          () => syncRegistration(),
          { immediate: !instance, flush: "sync" },
        )
      : null;

  if (instance) {
    onMounted(() => {
      componentActive = true;
      syncRegistration();
    });
    onActivated(() => {
      componentActive = true;
      syncRegistration();
    });
    onDeactivated(() => {
      componentActive = false;
      syncRegistration();
    });
    onUnmounted(() => {
      componentActive = false;
      stopWatch?.();
      syncRegistration();
    });
  } else {
    syncRegistration();
  }

  return () => {
    componentActive = false;
    stopWatch?.();
    if (unregister) {
      unregister();
      unregister = null;
    }
  };
}
