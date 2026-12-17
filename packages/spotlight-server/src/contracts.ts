import type { FastifyInstance } from "fastify";
import type {
  AgentUiContext,
  CreateRunRequest,
  FrontendToolDescriptorV1,
  HostToolResultRequest,
  ToolExecutionTargetV1,
} from "@inupedia/spotlight-protocol";
import type { ClientToolInputNormalizationRemoval } from "./tools.js";

export type AgentRoute = "knowledge" | "action" | "clarify";

/** Which evidence source to use on the knowledge lane. Never run both in parallel. */
export type KnowledgeSource = "web" | "knowledge";

export type WorkflowLane =
  | "knowledge"
  | "action"
  | "clarify"
  | "memory_mutate"
  | "knowledge_then_action";

export type EvidenceSufficiency = "enough" | "partial" | "none";

export interface IntentDecision {
  route: AgentRoute;
  confidence: number;
  reason: string;
  requestedToolNames: string[];
  /** Structured arguments extracted for an exactly selected Skill tool. */
  requestedToolInput?: Record<string, unknown>;
  /** Sanitized paths removed before Tool schema validation; values are never recorded. */
  toolInputNormalization?: ClientToolInputNormalizationRemoval[];
  explicitActionEvidence: string | null;
  /** Consumer Skills deterministically matched for this turn. */
  matchedSkillNames?: string[];
  /**
   * Knowledge lane only. `web` skips the project knowledge base (Yuxi).
   * `knowledge` skips public web search. Resolved again at gather time
   * against which providers are actually configured.
   */
  knowledgeSource?: KnowledgeSource;
}

export interface KnowledgeEvidence {
  content: string;
  title?: string;
  url?: string;
  score?: number;
  metadata?: Record<string, unknown>;
}

export interface EvidenceBundle {
  items: KnowledgeEvidence[];
  citations: string[];
  sufficiency: EvidenceSufficiency;
  rawSummary?: string;
  sourceSummaries: string[];
  attemptedSources: string[];
  completedSources: string[];
  /** When true, checkpointed evidence from prior turns is discarded. */
  turnReset?: boolean;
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
  /**
   * Compact, server-side catalogs used to resolve named UI targets before the
   * LLM router. This keeps large target sets out of prompts while making exact
   * names and aliases deterministic.
   */
  namedTargetCatalogs?: SpotlightNamedTargetCatalog[];
  /** Soft timeout for slow knowledge providers before falling back to web search. */
  knowledgeSoftTimeoutMs?: number;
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
  /**
   * Latest observation of the browser UI. Seeded from the run request and
   * refreshed after every host call, so callers must read it at the moment they
   * build a prompt rather than capturing it once.
   */
  observed?: () => AgentUiContext | undefined;
}

export interface SpotlightRunResult {
  route: AgentRoute;
  assistantReply: string;
  decision: IntentDecision;
  invokedClientTools: string[];
}
