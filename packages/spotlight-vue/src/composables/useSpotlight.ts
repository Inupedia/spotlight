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
  CLIENT_TOOL_META,
  defineTool,
  getClientToolDescriptor,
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
  /**
   * Optional `useSpotlightReady` barrier label(s) this tool group depends on.
   * While a required barrier is unready/timed-out, these tools are withheld from `activeTools`
   * (and return `{ status: "not_ready", timedOut }` if invoked directly) while other ready
   * tools continue working normally.
   */
  requiresReady?: string | string[];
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
  const rawTools = normalizeActionEntries(actions);
  const instance = getCurrentInstance();
  const scope = resolveCurrentSpotlightScope(options.scope);
  const requiredBarriers = options.requiresReady
    ? (Array.isArray(options.requiresReady)
        ? options.requiresReady
        : [options.requiresReady]
      )
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  const tools =
    requiredBarriers.length > 0
      ? rawTools.map((tool) => {
          const meta = tool[CLIENT_TOOL_META];
          const desc = getClientToolDescriptor(tool);
          return defineTool({
            name: desc.name,
            description: desc.description,
            schema: {
              input: desc.inputSchema,
              ...(desc.outputSchema ? { output: desc.outputSchema } : {}),
            },
            tier: desc.tier,
            sideEffect: desc.sideEffect,
            replayPolicy: desc.replayPolicy,
            riskLevel: desc.riskLevel,
            requiresConfirmation: desc.requiresConfirmation,
            namespace: desc.namespace,
            deferLoading: desc.deferLoading,
            ensure: meta.ensure,
            when: meta.when,
            handler: async (input, ctx) => {
              const unready = requiredBarriers.filter(
                (label) => !scope.isBarrierReadySync(label),
              );
              if (unready.length > 0) {
                return {
                  ok: false,
                  status: "not_ready" as const,
                  timedOut: unready,
                  error: `依赖页面资源尚未就绪：${unready.join(", ")}`,
                };
              }
              return tool(input, ctx);
            },
          });
        })
      : rawTools;

  let unregister: (() => void) | null = null;
  let componentActive = !instance;

  const syncRegistration = () => {
    const shouldMount = componentActive && readEnabled(options.enabled);
    if (shouldMount && !unregister) {
      unregister = scope.registerTools(tools, {
        requiresReady: options.requiresReady,
      });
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
