import {
  getCurrentInstance,
  isRef,
  onActivated,
  onDeactivated,
  onMounted,
  onUnmounted,
  type Ref,
} from "vue";
import {
  resolveCurrentSpotlightScope,
  type SpotlightScope,
  type SpotlightWaitForReadyOptions,
  type SpotlightWaitForReadyResult,
} from "../runtime/dynamicScope.js";

export interface UseSpotlightReadyOptions {
  /** Human-readable label for diagnostics (e.g. `"cesium-geojson"`, `"bim-tileset"`). */
  label?: string;
  /** Maximum milliseconds Spotlight waits for this barrier after navigation/action. Defaults to 5000ms. */
  timeoutMs?: number;
  /** Optional explicit SpotlightScope override. */
  scope?: SpotlightScope;
}

/**
 * Register a page, async view, GIS (Cesium), or BIM (Three.js / 3D Tiles) readiness
 * barrier so Spotlight automatically waits for the page/scene to stabilize before
 * snapshotting `uiContext` and `activeTools` for the next DSH Agent step.
 *
 * Examples:
 * ```ts
 * useSpotlightReady(() => Boolean(cesiumStore.geojsonObject), {
 *   label: "cesium-geojson-layers",
 *   timeoutMs: 8000,
 * });
 * ```
 */
export function useSpotlightReady(
  source: boolean | Ref<boolean> | (() => boolean | Promise<boolean>) | Promise<unknown>,
  options: UseSpotlightReadyOptions = {},
): () => void {
  const scope = resolveCurrentSpotlightScope(options.scope);
  const instance = getCurrentInstance();

  let promiseResolved = false;
  if (source instanceof Promise) {
    void source.then(
      () => {
        promiseResolved = true;
      },
      () => {
        promiseResolved = true;
      },
    );
  }

  const check = (): boolean | Promise<boolean> => {
    if (source instanceof Promise) {
      if (promiseResolved) return true;
      return source.then(
        () => true,
        () => true,
      );
    }
    if (typeof source === "function") {
      return source();
    }
    if (isRef(source)) {
      return Boolean(source.value);
    }
    return Boolean(source);
  };

  let unregister: (() => void) | null = null;
  const mountBarrier = () => {
    if (!unregister) {
      unregister = scope.registerReadyBarrier({
        label: options.label,
        timeoutMs: options.timeoutMs,
        check,
      });
    }
  };
  const unmountBarrier = () => {
    if (unregister) {
      unregister();
      unregister = null;
    }
  };

  if (instance) {
    // Register immediately on setup so navigation barriers take effect before first paint.
    mountBarrier();
    onMounted(mountBarrier);
    onActivated(mountBarrier);
    onDeactivated(unmountBarrier);
    onUnmounted(unmountBarrier);
  } else {
    mountBarrier();
  }

  return unmountBarrier;
}

/**
 * Programmatically await all active `useSpotlightReady` barriers in the current
 * (or specified) `SpotlightScope`.
 */
export function waitForSpotlightReady(
  options: SpotlightWaitForReadyOptions & { scope?: SpotlightScope } = {},
): Promise<SpotlightWaitForReadyResult> {
  const { scope, ...rest } = options;
  return resolveCurrentSpotlightScope(scope).waitForReady(rest);
}
