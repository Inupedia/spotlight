import {
  getCurrentInstance,
  onActivated,
  onDeactivated,
  onMounted,
  onUnmounted,
} from "vue";
import {
  registerDynamicContextSlice,
  resolveCurrentSpotlightScope,
  type SpotlightScope,
} from "../runtime/dynamicScope.js";

/**
 * Declare a live UI context slice bound to the current Vue component's lifecycle.
 *
 * While mounted/active, `getter()` is merged under `key` in Spotlight's live
 * `<live_page_context>` snapshot without breaking DeepSeek system prompt KV cache.
 */
export function useSpotlightContext<T>(
  key: string,
  getter: () => T,
  options?: { scope?: SpotlightScope },
): () => void {
  const instance = getCurrentInstance();
  const scope = resolveCurrentSpotlightScope(options?.scope);
  let unregister: (() => void) | null = null;

  const mountSlice = () => {
    if (!unregister) {
      unregister = registerDynamicContextSlice(key, getter, scope);
    }
  };

  const unmountSlice = () => {
    if (unregister) {
      unregister();
      unregister = null;
    }
  };

  if (instance) {
    onMounted(mountSlice);
    onActivated(mountSlice);
    onDeactivated(unmountSlice);
    onUnmounted(unmountSlice);
  } else {
    mountSlice();
  }

  return unmountSlice;
}
