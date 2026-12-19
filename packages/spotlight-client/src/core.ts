/**
 * Framework-agnostic, DOM-free, Node-free, YAML-free Spotlight Core entry (`/core`).
 * Shared across Vue, React, Vanilla JS, and headless consumers.
 */
export type { SpotlightClientConfig } from "./http.js";
export {
  CLIENT_TOOL_META,
  createClientToolManifest,
  createClientToolRegistry,
  defineClientTool,
  defineTool,
  getClientToolDescriptor,
  SpotlightToolValidationError,
  type ClientTool,
  type ClientToolEffectOptions,
  type ClientToolExecutionContext,
  type ClientToolHandler,
  type ClientToolOptions,
  type ClientToolSchemaOverride,
  type DefineToolOptions,
  type GeneratedClientToolMeta,
} from "./clientTool.js";
export {
  createCollectionResourceProvider,
  defineResourceProvider,
  type CreateCollectionResourceOptions,
  type SpotlightCollectionResourceAction,
  type SpotlightResourceAction,
  type SpotlightResourceProvider,
  type SpotlightResourceProviderOptions,
} from "./resourceProvider.js";
export {
  appendProjectQuery,
  buildJsonHeaders,
  createSpotlightHttp,
  normalizeServerUrl,
  resolveJsonHeaders,
  resolveSpotlightClientConfig,
  SpotlightHttpError,
  type SpotlightHttp,
} from "./http.js";
export * from "./expose.js";
export * from "./runtime/index.js";
export * from "./appClient.js";
export * from "./turnDriver.js";
export type {
  AgentUiContext,
  FrontendToolDescriptorV1,
  FrontendToolManifestV1,
  HostToolResultRequest,
  HostToolResultResponse,
  SpotlightActiveToolDeltaV1,
  SpotlightActiveToolUpdateV1,
  SpotlightContentItem,
  SpotlightDiagnosticV1,
  SpotlightItem,
  SpotlightResourceRef,
  SpotlightResourceSearchInput,
  SpotlightResourceSearchResult,
  SpotlightResourceStatus,
  SpotlightSkill,
  SpotlightToolResultEnvelope,
  SpotlightTurnEvent,
} from "@inupedia/spotlight-protocol";
