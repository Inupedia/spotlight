import type {
  AgentUiContext,
  SpotlightCommandCatalog,
  SpotlightCommandCatalogVideoChannel,
  SpotlightSkill,
} from "@inupedia/spotlight-protocol";
import type {
  ClientTool,
  SpotlightClientConfig,
  SpotlightResourceProvider,
} from "@inupedia/spotlight-client";
import type { SpotlightUiPrompts } from "./remote/meta.js";
import type { SpotlightScope } from "./runtime/dynamicScope.js";
import type { ToolResult } from "./types/toolResult.js";

export interface SpotlightQuickAction {
  id: string;
  label: string;
  /** Registered tool name executed through the standard authorization & approval pipeline. */
  toolId: string;
  args?: Record<string, unknown>;
}

export type SpotlightActivationMode = "on-demand" | "eager";

export type SpotlightConfig = SpotlightClientConfig & {
  /** Optional explicit runtime scope for multi-instance isolation. */
  scope?: SpotlightScope;
  /** Optional deployment environment ID verified against server. */
  environmentId?: string;
  /** Optional tenant ID for cache & storage isolation. */
  tenantId?: string;
  /** Optional precompiled skill content digest from `virtual:spotlight/skills`. */
  skillVersion?: string;
  /** When true, do not inherit global static `@spotlight` tools into this instance. */
  isolateAutoDiscovered?: boolean;
  /** Max time (ms) to wait for `useSpotlightReady` barriers after navigation/tool calls. Defaults to 5000ms. */
  pageReadyTimeoutMs?: number;
  /** Legacy compatibility option: wait for ALL barriers after every tool call (1.1.1 behavior). Default false in 1.2. */
  legacyGlobalReadyWait?: boolean;
  /** Generic quick actions referencing registered tool IDs. */
  quickActions?: SpotlightQuickAction[];
  /** Browser tools registered with defineClientTool(). */
  tools?: ClientTool[] | (() => ClientTool[]);
  /** Large dynamic business catalogs exposed through generated Resource Tools. */
  resources?: SpotlightResourceProvider[] | (() => SpotlightResourceProvider[]);
  /** Immutable frontend build identifier used to bind the production manifest. */
  frontendBuildId?: string;
  /** Consumer-owned Skills sent to the server for LangGraph planning. */
  skills?: SpotlightSkill[] | (() => SpotlightSkill[]);
  /** Preferred: host resolves bundled + inline skills per run. */
  getSkillsForRun?: () => SpotlightSkill[];
  /** Optional dynamic catalog overlay (e.g. live video channels). */
  catalogOverlay?: () => SpotlightCommandCatalog | null | undefined;
  /** Optional static video channel metadata for catalog merge / meta fallback. */
  videoChannels?: SpotlightCommandCatalogVideoChannel[];
  /** Called when video channel meta is loaded from server or fallback. */
  onVideoChannelsLoaded?: (
    channels: SpotlightCommandCatalogVideoChannel[],
  ) => void;
  /** Bundled ui-prompts when server meta is unavailable. */
  uiPromptsFallback?: SpotlightUiPrompts;
  /** Per-run UI context reported to server. */
  getUiContext?: () => AgentUiContext;
  /** Stable authenticated subject id. Omit to disable cross-session memory. */
  getMemorySubjectId?: () => string | null | undefined;
  /** Required for high-risk or external-state Tools unless pre-approved by Turn policy. */
  approveTool?: (request: {
    name: string;
    displayName: string;
    input: Record<string, unknown>;
    reason?: string;
  }) => boolean | Promise<boolean>;
  /** Optional UI-only quick actions. */
  quickPanelActions?: SpotlightQuickPanelActions;
  /** Override suggested question chips (defaults use server ui-prompts). */
  getSuggestedQuestions?: (params: {
    sceneLevel: number | null | undefined;
    smallTab?: string | null;
    activeTarget?: string | null;
    [key: string]: unknown;
  }) => string[];
};

export type SpotlightQuickPanelActions = {
  triggerProgressAction?: () => Promise<ToolResult<void>>;
  triggerSimulationProgressAction?: () => Promise<ToolResult<void>>;
};

/** Validate a flat Client Tool configuration. */
export function defineSpotlightConfig(input: SpotlightConfig): SpotlightConfig {
  const config = input;
  if (!config.projectId?.trim()) {
    throw new Error("Spotlight config: projectId is required");
  }
  if (!config.serverUrl?.trim()) {
    throw new Error("Spotlight config: serverUrl is required");
  }
  return config;
}

export const SPOTLIGHT_CONFIG_KEY = Symbol("spotlight-config");

import type { SpotlightAvatarConfig } from "./avatar/config.js";
import type { SpotlightVoiceConfig } from "@inupedia/spotlight-protocol";

export type SpotlightUiMode = "lite" | "full" | "headless";

export type SpotlightVueUiOptions = {
  /**
   * UI runtime footprint mode:
   * - `"lite"` (default): command bar, shortcuts, execution/approval/question HUD (<50 KB gzip; zero voice/Live2D/QR overhead).
   * - `"full"`: full assistant shell including voice STT/TTS, phone QR pairing, and optional Live2D/Spine digital human.
   * - `"headless"`: capability registry, context, router sync, and protocol client with zero mounted UI.
   */
  mode?: SpotlightUiMode;
  /**
   * UI activation strategy:
   * - `"on-demand"` (recommended in 1.2): zero UI chunks mounted at boot; loads on first hotkey/open() call.
   * - `"eager"` (1.1.1 default compatibility): mounts UI shell immediately on plugin install.
   */
  activation?: SpotlightActivationMode;
  /** Mount command panel + thinking UI (default: true; `false` is equivalent to `mode: "headless"`). */
  enabled?: boolean;
  /** Enable digital-human overlay, ⌘/Ctrl+L, and answer TTS (default: false). */
  avatarEnabled?: boolean;
  /** Avatar copy + Spine asset paths (when avatarEnabled). */
  avatar?: SpotlightAvatarConfig;
  /** HTTP speech (STT/TTS). Independent of the LLM provider. */
  voice?: SpotlightVoiceConfig;
};

/** `app.use(SpotlightVue, config)` is preferred; nested config remains source-compatible. */
export type SpotlightVuePluginOptions =
  | (SpotlightVueUiOptions & { config: SpotlightConfig })
  | (SpotlightConfig & SpotlightVueUiOptions & { config?: never });
