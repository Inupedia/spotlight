import type { FastifyInstance } from "fastify";
import type {
  AgentUiContext,
  FrontendToolManifestV1,
  CreateRunRequest,
  FrontendToolDescriptorV1,
  HostToolResultRequest,
  ToolExecutionTargetV1,
} from "@inupedia/spotlight-protocol";

export type AgentRoute = "knowledge" | "action" | "clarify";

export interface KnowledgeEvidence {
  content: string;
  title?: string;
  url?: string;
  score?: number;
  metadata?: Record<string, unknown>;
}

export interface SpotlightToolCallInfo {
  id: string;
  name: string;
  input: Record<string, unknown>;
  displayName: string;
  target?: ToolExecutionTargetV1;
}

export type SpotlightKnowledgeToolStreamEvent =
  | {
      type: "start";
      call: SpotlightToolCallInfo;
    }
  | {
      type: "progress";
      call: SpotlightToolCallInfo;
      summary: string;
    }
  | {
      type: "result";
      call: SpotlightToolCallInfo;
      success: boolean;
      summary: string;
      output?: unknown;
      error?: string;
    };

export interface KnowledgeQuery {
  query: string;
  projectId: string;
  sessionId: string;
  limit?: number;
  signal?: AbortSignal;
  onToolEvent?: (event: SpotlightKnowledgeToolStreamEvent) => void;
}

export interface ProviderReadinessCheck {
  ok: boolean;
  detail?: string;
}

export interface KnowledgeProvider {
  readonly id: string;
  search(input: KnowledgeQuery): Promise<KnowledgeEvidence[]>;
  checkReady?(signal?: AbortSignal): Promise<ProviderReadinessCheck>;
}

export interface WebSearchProvider {
  readonly id: string;
  search(input: KnowledgeQuery): Promise<KnowledgeEvidence[]>;
  checkReady?(signal?: AbortSignal): Promise<ProviderReadinessCheck>;
}

export type ServerToolDomain = "knowledge" | "web" | "project";
export type ServerToolEffect = "read" | "write" | "external";

export interface ServerToolMetadata {
  domain: ServerToolDomain;
  effect: ServerToolEffect;
  risk: "low" | "medium" | "high";
}

export interface SpotlightServerTool {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  metadata: ServerToolMetadata;
  invoke(input: Record<string, unknown>, context: RunContext): Promise<unknown>;
}

export interface SpotlightNamedTargetCatalog {
  skillName: string;
  toolName: string;
  inputKey: string;
  targets: Array<{ id: string; name: string; aliases: string[] }>;
}

export interface ProjectPack {
  projectId: string;
  systemPrompt?: string;
  clarificationPrompt?: string;
  knowledgeProvider?: KnowledgeProvider;
  webSearchProvider?: WebSearchProvider;
  serverTools: SpotlightServerTool[];
  uiPrompts?: Record<string, unknown>;
  videoChannels?: Array<{ id: string; name: string; aliases: string[] }>;
  /** Server-only, explicit allowlist for live video stream relays. */
  videoStreams?: Array<{ id: string; url: string }>;
  namedTargetCatalogs?: SpotlightNamedTargetCatalog[];
  /** Soft timeout for slow knowledge providers. */
  knowledgeSoftTimeoutMs?: number;
  /**
   * Optional server-pinned trusted client tool manifest published by CI/CD or project ops.
   * When present, the server uses this manifest (rather than client-submitted initialize
   * payloads) as the authoritative root of trust for tool schemas and risk/approval gates.
   */
  trustedToolManifest?: FrontendToolManifestV1;
  /** Project-specific Fastify route extension hook (e.g. custom media relays or webhooks). */
  registerRoutes?: (app: FastifyInstance) => void | Promise<void>;
}

export interface RunAuthContext {
  subjectId?: string;
  tenantId?: string;
  roles?: string[];
  rawToken?: string;
  mode: "jwt" | "api_key" | "unauthenticated";
}

export interface HostActionCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  displayName: string;
}

export interface HostActionBridge {
  request(call: HostActionCall): Promise<HostToolResultRequest>;
}

export interface RunContext {
  request: CreateRunRequest & {
    memorySubjectId?: string;
    clientToolManifest?: {
      tools: FrontendToolDescriptorV1[];
    };
  };
  runId: string;
  project: ProjectPack;
  host: HostActionBridge;
  signal: AbortSignal;
  /** Verified server-side auth context available to server data tools. */
  auth?: RunAuthContext;
  /** Latest observation of the browser UI. */
  observed?: () => AgentUiContext | undefined;
}
