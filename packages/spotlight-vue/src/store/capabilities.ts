import { getSpotlightUiPrompts } from "../remote/meta.js";

export interface SuggestedQuestionContext {
  sceneLevel?: number | null | undefined;
  smallTab?: string | null;
  activeTarget?: string | null;
  [key: string]: unknown;
}

function pickSuggestionChips(params: SuggestedQuestionContext): string[] {
  const chips = getSpotlightUiPrompts().suggestionChips;
  if (
    params.activeTarget &&
    chips[`activeTarget:${params.activeTarget}`]?.length
  ) {
    return [...chips[`activeTarget:${params.activeTarget}`]!];
  }
  if (params.smallTab && chips[`smallTab:${params.smallTab}`]?.length) {
    return [...chips[`smallTab:${params.smallTab}`]!];
  }
  if (params.sceneLevel != null && chips[`sceneLevel:${params.sceneLevel}`]?.length) {
    return [...chips[`sceneLevel:${params.sceneLevel}`]!];
  }
  // Support arbitrary consumer-defined context keys (e.g. `route:/dashboard`, `view:bim`).
  for (const [key, value] of Object.entries(params)) {
    if (
      key === "activeTarget" ||
      key === "smallTab" ||
      key === "sceneLevel" ||
      value == null
    ) {
      continue;
    }
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      const matched = chips[`${key}:${String(value)}`];
      if (matched?.length) return [...matched];
    }
  }
  return chips.default?.length ? [...chips.default] : ["你能做什么"];
}

/** UI suggestion chips from spotlight-server `/v1/meta/ui-prompts`. */
export function getSuggestedQuestions(params: SuggestedQuestionContext): string[] {
  return pickSuggestionChips(params);
}
