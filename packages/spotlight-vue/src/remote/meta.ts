import type { SpotlightCommandCatalogVideoChannel } from "@inupedia/spotlight-protocol";
import { getSpotlightConfig } from "../plugin.js";
import type { SpotlightScope } from "../runtime/dynamicScope.js";
import { appendSpotlightProjectQuery } from "./httpConfig.js";
import { getSpotlightJson } from "./serverJson.js";

export type SpotlightUiPrompts = {
  capabilityHelpPatterns: string[];
  capabilityHelpFooter?: string;
  suggestionChips: Record<string, string[]>;
};

export type SpotlightVideoChannelMeta = SpotlightCommandCatalogVideoChannel;

/** Per-project/server isolated metadata cache (prevents cross-project leakage in 1.2). */
const uiPromptsCacheByKey = new Map<string, SpotlightUiPrompts>();
const metaInflightByKey = new Map<string, Promise<void>>();

const DEFAULT_UI_PROMPTS: SpotlightUiPrompts = {
  capabilityHelpPatterns: [],
  suggestionChips: {
    default: ["你能做什么"],
  },
};

function cacheKeyForScope(scope?: SpotlightScope): string {
  const config = getSpotlightConfig(scope);
  return `${config.serverUrl}::${config.tenantId ?? ""}::${config.projectId}::${config.environmentId ?? ""}`;
}

function asUiPrompts(raw: unknown, scope?: SpotlightScope): SpotlightUiPrompts {
  const parsed = raw as SpotlightUiPrompts;
  if (
    parsed &&
    Array.isArray(parsed.capabilityHelpPatterns) &&
    parsed.suggestionChips &&
    typeof parsed.suggestionChips === "object"
  ) {
    return parsed;
  }
  return getSpotlightConfig(scope).uiPromptsFallback ?? DEFAULT_UI_PROMPTS;
}

function asVideoChannels(
  raw: unknown,
  scope?: SpotlightScope,
): SpotlightVideoChannelMeta[] {
  if (!Array.isArray(raw)) {
    return getSpotlightConfig(scope).videoChannels ?? [];
  }
  return raw.filter(
    (item): item is SpotlightVideoChannelMeta =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as SpotlightVideoChannelMeta).id === "string" &&
      typeof (item as SpotlightVideoChannelMeta).label === "string" &&
      Array.isArray((item as SpotlightVideoChannelMeta).aliases),
  );
}

/**
 * Fetch per-project ui-prompts (and video-channels ONLY when media capability is explicitly enabled).
 * Ordinary applications never issue `/v1/meta/video-channels` requests.
 */
export async function ensureSpotlightMeta(
  signal?: AbortSignal,
  scope?: SpotlightScope,
): Promise<void> {
  const key = cacheKeyForScope(scope);
  if (uiPromptsCacheByKey.has(key)) return;
  const inflight = metaInflightByKey.get(key);
  if (inflight) {
    await inflight;
    return;
  }
  const promise = (async () => {
    const config = getSpotlightConfig(scope);
    const shouldFetchVideoChannels = Boolean(
      config.onVideoChannelsLoaded || config.videoChannels?.length,
    );
    try {
      const uiReq = getSpotlightJson<{ prompts: unknown }>(
        appendSpotlightProjectQuery("/v1/meta/ui-prompts"),
        signal,
      );
      if (shouldFetchVideoChannels) {
        const [uiPayload, videoPayload] = await Promise.all([
          uiReq,
          getSpotlightJson<{ channels: unknown }>(
            appendSpotlightProjectQuery("/v1/meta/video-channels"),
            signal,
          ),
        ]);
        uiPromptsCacheByKey.set(key, asUiPrompts(uiPayload.prompts, scope));
        config.onVideoChannelsLoaded?.(
          asVideoChannels(videoPayload.channels, scope),
        );
      } else {
        const uiPayload = await uiReq;
        uiPromptsCacheByKey.set(key, asUiPrompts(uiPayload.prompts, scope));
      }
    } catch {
      uiPromptsCacheByKey.set(
        key,
        config.uiPromptsFallback ?? DEFAULT_UI_PROMPTS,
      );
      if (config.videoChannels?.length) {
        config.onVideoChannelsLoaded?.(config.videoChannels);
      }
    } finally {
      metaInflightByKey.delete(key);
    }
  })();
  metaInflightByKey.set(key, promise);
  await promise;
}

export function getSpotlightUiPrompts(
  scope?: SpotlightScope,
): SpotlightUiPrompts {
  try {
    const key = cacheKeyForScope(scope);
    return (
      uiPromptsCacheByKey.get(key) ??
      getSpotlightConfig(scope).uiPromptsFallback ??
      DEFAULT_UI_PROMPTS
    );
  } catch {
    return DEFAULT_UI_PROMPTS;
  }
}

export function resetSpotlightMetaCacheForTests(): void {
  uiPromptsCacheByKey.clear();
  metaInflightByKey.clear();
}
