import {
  getCurrentInstance,
  onActivated,
  onDeactivated,
  onMounted,
  onUnmounted,
} from "vue";
import { registerDynamicContextSlice } from "../runtime/dynamicScope.js";

/**
 * Declare a live UI context slice bound to the current Vue component's lifecycle.
 *
 * While mounted/active, `getter()` is merged under `key` in Spotlight's live
 * `<live_page_context>` snapshot without breaking DeepSeek system prompt KV cache.
 */
export function useSpotlightContext<T>(
  key: string,
  getter: () => T,
): () => void {
  const instance = getCurrentInstance();
  let unregister: (() => void) | null = null;

  const mountSlice = () => {
    if (!unregister) {
      unregister = registerDynamicContextSlice(key, getter);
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
