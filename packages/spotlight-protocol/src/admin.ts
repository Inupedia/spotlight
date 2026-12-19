import type { FrontendToolManifestV1 } from "./capabilities.js";
import type { SpotlightSkill } from "./index.js";
import type { SpotlightWorkflowDefinitionV1 } from "./workflows.js";

export type SpotlightAdminRole = "viewer" | "editor" | "publisher" | "auditor";

export interface SpotlightToolPolicyOverrideV1 {
  toolName: string;
  disabled?: boolean;
  /** Role names allowed to execute this tool; omit to allow all project roles. */
  allowedRoles?: string[];
  /** Force confirmation even if the base descriptor did not require it. Never weakens confirmation. */
  forceConfirmation?: boolean;
  /** Optional declarative data-scope filter keys enforced server-side. */
  dataScope?: Record<string, string | number | boolean>;
}

export interface SpotlightProjectPolicyV1 {
  toolOverrides?: SpotlightToolPolicyOverrideV1[];
  emergencyDisabledTools?: string[];
  defaultApprovalMode?: "never" | "on_risk" | "always";
}

export interface SpotlightProjectSuggestedPromptRuleV1 {
  id: string;
  label: string;
  prompt: string;
  /** Context key-value match conditions (all specified fields must match). */
  whenContext?: Record<string, string | number | boolean>;
  priority?: number;
  /** Optional direct registered tool ID for quick action execution. */
  toolId?: string;
  toolArgs?: Record<string, unknown>;
}

/**
 * Declarative Project Pack payload accepted by the Admin API.
 * Strictly forbids host filesystem paths, env-var interpolation, or arbitrary module imports.
 */
export interface SpotlightProjectConfigPayloadV1 {
  projectId: string;
  displayName: string;
  tenantId: string;
  environmentId: string;
  enabled: boolean;
  systemPrompt?: string;
  allowedModels?: string[];
  defaultModel?: string;
  /** References to server-pre-registered provider & secret IDs only (never raw secrets). */
  knowledgeProviderRefs?: string[];
  aliases?: Record<string, string[]>;
  suggestedPrompts?: SpotlightProjectSuggestedPromptRuleV1[];
  trustedManifest?: FrontendToolManifestV1;
  frontendBuildId?: string;
  skills?: SpotlightSkill[];
  workflows?: SpotlightWorkflowDefinitionV1[];
  policy?: SpotlightProjectPolicyV1;
  members?: Array<{ subjectId: string; roles: string[] }>;
}

export interface SpotlightProjectRevisionV1 {
  revision: number;
  projectId: string;
  environmentId: string;
  createdAt: number;
  author: string;
  reason: string;
  payload: SpotlightProjectConfigPayloadV1;
  restoredFromRevision?: number;
}

export interface SpotlightAuditEntryV1 {
  id: string;
  at: number;
  actor: string;
  actorRoles: SpotlightAdminRole[];
  projectId: string;
  environmentId: string;
  action:
    | "project.create"
    | "draft.update"
    | "draft.validate"
    | "revision.publish"
    | "revision.rollback"
    | "project.disable"
    | "project.enable"
    | "policy.emergency_disable";
  revision?: number;
  reason?: string;
  summary: string;
}

export interface SpotlightProjectSummaryV1 {
  projectId: string;
  displayName: string;
  tenantId: string;
  environmentId: string;
  enabled: boolean;
  activeRevision: number;
  draftRevision: number;
  hasUnpublishedDraft: boolean;
  updatedAt: number;
}
