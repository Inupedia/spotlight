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
  type ClientToolEffectOptions,
  type SpotlightActionEntry,
  type SpotlightReadySource,
} from "@inupedia/spotlight-client/core";
import {
  resolveCurrentSpotlightScope,
  type SpotlightScope,
} from "../runtime/dynamicScope.js";

export interface UseSpotlightOptions {
  /**
   * Optional reactive condition controlling whether this group (tools, context, ready signals)
   * is currently active in the agent's scope.
   */
  enabled?: boolean | Ref<boolean> | (() => boolean);
  /** Named JSON context projections active while this component/group is mounted & enabled. */
  context?: Record<string, () => unknown>;
  /** Named ready signals registered while this component/group is mounted & enabled. */
  ready?: Record<string, SpotlightReadySource>;
  /**
   * Pre-execution readiness requirement(s). Tools in this group are withheld from activeTools
   * until all listed ready conditions resolve true.
   */
  requiresReady?: string | string[];
  /**
   * Post-execution effect wait declarations keyed by tool name in this group
   * (e.g. `{ openTicket: { waitFor: ["detail"], timeoutMs: 4000 } }`).
   */
  effects?: Record<string, ClientToolEffectOptions>;
  /** Optional explicit SpotlightScope override for multi-instance hosts. */
  scope?: SpotlightScope;
}

function readEnabled(enabled: UseSpotlightOptions["enabled"]): boolean {
  if (enabled === undefined) return true;
  if (typeof enabled === "function") return Boolean(enabled());
  if (isRef(enabled)) return Boolean(enabled.value);
  return Boolean(enabled);
}

/**
 * Register component-scoped or state-scoped browser actions, context projections,
 * ready signals, and post-action effects into Spotlight.
 *
 * First argument is ALWAYS the action map/array so tools literally named `"actions"`
 * or `"resources"` never collide with configuration options.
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
            requiresReady: meta.requiresReady,
            effects: meta.effects,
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
      unregister = scope.registerActionGroup(tools, {
        enabled: () => componentActive && readEnabled(options.enabled),
        context: options.context,
        ready: options.ready,
        requiresReady: options.requiresReady,
        effects: options.effects,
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
