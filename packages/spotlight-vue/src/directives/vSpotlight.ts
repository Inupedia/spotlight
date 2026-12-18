import type { Directive, DirectiveBinding } from "vue";
import { defineTool } from "@inupedia/spotlight-client";
import {
  getSpotlightScopeForApp,
  registerDynamicTools,
  resolveCurrentSpotlightScope,
  type SpotlightScope,
} from "../runtime/dynamicScope.js";

export type VSpotlightBindingValue =
  | string
  | {
      name?: string;
      description: string;
    };

const ELEMENT_DISPOSER = Symbol("spotlight-directive-dispose");
let autoDirectiveSeq = 0;

type SpotlightHTMLElement = HTMLElement & {
  [ELEMENT_DISPOSER]?: () => void;
};

function slugifyToolName(raw: string): string {
  const ascii = raw
    .normalize("NFKC")
    .replace(/[^a-zA-Z0-9_]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
  if (ascii.length >= 3) return `ui_${ascii.slice(0, 48)}`;
  autoDirectiveSeq += 1;
  return `ui_element_${autoDirectiveSeq}`;
}

function resolveDirectiveScope(
  binding: DirectiveBinding<VSpotlightBindingValue>,
): SpotlightScope {
  const app = (
    binding.instance as unknown as {
      $?: { appContext?: { app?: unknown } };
    } | null
  )?.$?.appContext?.app;
  return getSpotlightScopeForApp(app) ?? resolveCurrentSpotlightScope();
}

function mountElementTool(
  el: SpotlightHTMLElement,
  binding: DirectiveBinding<VSpotlightBindingValue>,
): void {
  el[ELEMENT_DISPOSER]?.();
  const value = binding.value;
  if (!value) return;
  const description =
    typeof value === "string" ? value.trim() : value.description?.trim();
  if (!description) return;
  const explicitName =
    typeof value === "object" && value.name?.trim() ? value.name.trim() : "";
  const name =
    explicitName ||
    el.getAttribute("data-spotlight-name")?.trim() ||
    (el.id ? `ui_click_${el.id.replace(/[^a-zA-Z0-9_]+/gu, "_")}` : "") ||
    slugifyToolName(description);

  const tool = defineTool({
    name,
    description,
    tier: "navigate",
    sideEffect: "ui",
    replayPolicy: "safe",
    riskLevel: "low",
    schema: {
      input: { type: "object", properties: {}, additionalProperties: false },
    },
    handler: () => {
      el.click();
      return {
        ok: true,
        clicked: description,
      };
    },
  });

  const scope = resolveDirectiveScope(binding);
  el[ELEMENT_DISPOSER] = registerDynamicTools([tool], scope);
}

/**
 * `v-spotlight` Vue directive for zero-boilerplate exposure of low-risk visible
 * buttons and toggles:
 *
 * ```vue
 * <button v-spotlight="'展开地图图例'" @click="toggleLegend">图例</button>
 * ```
 */
export const vSpotlight: Directive<
  SpotlightHTMLElement,
  VSpotlightBindingValue
> = {
  mounted(el, binding) {
    mountElementTool(el, binding);
  },
  updated(el, binding) {
    if (binding.value !== binding.oldValue) {
      mountElementTool(el, binding);
    }
  },
  beforeUnmount(el) {
    el[ELEMENT_DISPOSER]?.();
    delete el[ELEMENT_DISPOSER];
  },
};
