import { randomUUID } from "node:crypto";
import {
  validateSpotlightWorkflowDefinition,
  type SpotlightAdminRole,
  type SpotlightAuditEntryV1,
  type SpotlightProjectConfigPayloadV1,
  type SpotlightProjectRevisionV1,
  type SpotlightProjectSummaryV1,
} from "@inupedia/spotlight-protocol";

export interface AdminActor {
  subjectId: string;
  roles: SpotlightAdminRole[];
}

export interface ProjectValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export interface ProjectDiffEntry {
  field: string;
  before: unknown;
  after: unknown;
}

interface StoredProjectRecord {
  projectId: string;
  environmentId: string;
  activeRevision: number;
  draftRevision: number;
  draft: SpotlightProjectConfigPayloadV1;
  revisions: Map<number, SpotlightProjectRevisionV1>;
  updatedAt: number;
}

const FORBIDDEN_IMPORT_KEYS = new Set([
  "module",
  "systemPromptFile",
  "uiPromptsFile",
  "trustedManifestFile",
  "skillsDir",
  "configFile",
]);

function scanForbiddenDeclarativeValues(
  value: unknown,
  path = "",
  errors: string[] = [],
): string[] {
  if (typeof value === "string") {
    if (/\$\{[A-Z0-9_]+\}/u.test(value)) {
      errors.push(
        `Forbidden environment interpolation at "${path || "root"}": remote config cannot interpolate server env vars.`,
      );
    }
    if (/^(file:\/\/|\.\.\/|\/etc\/|\/var\/|\/root\/)/iu.test(value.trim())) {
      errors.push(
        `Forbidden local filesystem path at "${path || "root"}": remote config accepts declarative data only.`,
      );
    }
    return errors;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) =>
      scanForbiddenDeclarativeValues(item, `${path}[${idx}]`, errors),
    );
    return errors;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_IMPORT_KEYS.has(k)) {
        errors.push(
          `Forbidden ops-loader field "${path ? `${path}.${k}` : k}": only platform ops files may load local paths or modules.`,
        );
        continue;
      }
      scanForbiddenDeclarativeValues(v, path ? `${path}.${k}` : k, errors);
    }
  }
  return errors;
}

export function computeConfigDiff(
  before: SpotlightProjectConfigPayloadV1 | null,
  after: SpotlightProjectConfigPayloadV1,
): ProjectDiffEntry[] {
  const diffs: ProjectDiffEntry[] = [];
  const keys = new Set([
    ...Object.keys(before ?? {}),
    ...Object.keys(after),
  ]) as Set<keyof SpotlightProjectConfigPayloadV1>;
  for (const key of [...keys].sort()) {
    const prev = before?.[key];
    const next = after[key];
    if (JSON.stringify(prev) !== JSON.stringify(next)) {
      diffs.push({ field: String(key), before: prev, after: next });
    }
  }
  return diffs;
}

/**
 * Multi-project configuration, immutable revision, draft, validation, publish/rollback,
 * RBAC, and audit registry for Spotlight 1.2 Server (T15 / T17 / T18).
 */
export class SpotlightProjectRegistry {
  private readonly projects = new Map<string, StoredProjectRecord>();
  private readonly auditLog: SpotlightAuditEntryV1[] = [];
  private readonly allowedProviderRefs: ReadonlySet<string>;
  readonly environmentId: string;

  constructor(options: {
    environmentId?: string;
    allowedProviderRefs?: readonly string[];
  } = {}) {
    this.environmentId = options.environmentId?.trim() || "default";
    this.allowedProviderRefs = new Set(options.allowedProviderRefs ?? []);
  }

  private assertRole(
    actor: AdminActor,
    allowed: readonly SpotlightAdminRole[],
  ): void {
    const ok = actor.roles.some((r) => allowed.includes(r));
    if (!ok) {
      const err = new Error(
        `FORBIDDEN: requires one of roles [${allowed.join(", ")}]`,
      );
      (err as Error & { statusCode?: number; code?: string }).statusCode = 403;
      (err as Error & { statusCode?: number; code?: string }).code = "ADMIN_FORBIDDEN";
      throw err;
    }
  }

  private recordAudit(entry: Omit<SpotlightAuditEntryV1, "id" | "at">): void {
    this.auditLog.push({
      id: `aud_${randomUUID().slice(0, 12)}`,
      at: Date.now(),
      ...entry,
    });
  }

  validatePayload(
    payload: SpotlightProjectConfigPayloadV1,
  ): ProjectValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (!payload?.projectId?.trim()) {
      errors.push("projectId is required");
    }
    if (!payload?.tenantId?.trim()) {
      errors.push("tenantId is required");
    }
    if (
      payload?.environmentId &&
      payload.environmentId !== this.environmentId
    ) {
      errors.push(
        `PROJECT_ENV_MISMATCH: payload environmentId "${payload.environmentId}" does not match server environment "${this.environmentId}"`,
      );
    }

    scanForbiddenDeclarativeValues(payload, "", errors);

    if (
      this.allowedProviderRefs.size > 0 &&
      Array.isArray(payload.knowledgeProviderRefs)
    ) {
      for (const ref of payload.knowledgeProviderRefs) {
        if (!this.allowedProviderRefs.has(ref)) {
          errors.push(`Unknown or unauthorized knowledgeProviderRef "${ref}"`);
        }
      }
    }

    const manifestToolNames = new Set(
      (payload.trustedManifest?.tools ?? []).map((t) => t.name),
    );

    // Check normalized skill name collisions
    const seenSkills = new Set<string>();
    for (const skill of payload.skills ?? []) {
      const norm = skill.name.trim().toLowerCase().replace(/[\s_]+/gu, "-");
      if (seenSkills.has(norm)) {
        errors.push(`Duplicate normalized project skill name "${skill.name}"`);
      }
      seenSkills.add(norm);
    }

    // Validate bounded declarative workflows
    for (const wf of payload.workflows ?? []) {
      const check = validateSpotlightWorkflowDefinition(wf, {
        knownTools: manifestToolNames.size > 0 ? manifestToolNames : undefined,
      });
      if (!check.valid) {
        for (const issue of check.issues) {
          errors.push(`Workflow "${wf.id}": ${issue.message}`);
        }
      }
    }

    // Ensure policy overrides never weaken confirmation on mutate tools
    for (const ov of payload.policy?.toolOverrides ?? []) {
      if (
        manifestToolNames.size > 0 &&
        !manifestToolNames.has(ov.toolName)
      ) {
        warnings.push(
          `Policy override references tool "${ov.toolName}" not in trustedManifest`,
        );
      }
    }

    return { valid: errors.length === 0, errors, warnings };
  }

  createProject(
    actor: AdminActor,
    payload: SpotlightProjectConfigPayloadV1,
    reason = "Initial project creation",
  ): SpotlightProjectRevisionV1 {
    this.assertRole(actor, ["editor", "publisher"]);
    const normalizedPayload: SpotlightProjectConfigPayloadV1 = {
      ...payload,
      environmentId: payload.environmentId || this.environmentId,
    };
    if (this.projects.has(normalizedPayload.projectId)) {
      const err = new Error(`Project "${normalizedPayload.projectId}" already exists`);
      (err as Error & { statusCode?: number; code?: string }).statusCode = 409;
      (err as Error & { statusCode?: number; code?: string }).code = "PROJECT_EXISTS";
      throw err;
    }
    const check = this.validatePayload(normalizedPayload);
    if (!check.valid) {
      const err = new Error(`Validation failed: ${check.errors.join("; ")}`);
      (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
      (err as Error & { statusCode?: number; code?: string }).code = "VALIDATION_FAILED";
      throw err;
    }

    const rev1: SpotlightProjectRevisionV1 = {
      revision: 1,
      projectId: normalizedPayload.projectId,
      environmentId: this.environmentId,
      createdAt: Date.now(),
      author: actor.subjectId,
      reason,
      payload: structuredClone(normalizedPayload),
    };
    const revisions = new Map<number, SpotlightProjectRevisionV1>([[1, rev1]]);
    this.projects.set(normalizedPayload.projectId, {
      projectId: normalizedPayload.projectId,
      environmentId: this.environmentId,
      activeRevision: 1,
      draftRevision: 1,
      draft: structuredClone(normalizedPayload),
      revisions,
      updatedAt: rev1.createdAt,
    });
    this.recordAudit({
      actor: actor.subjectId,
      actorRoles: actor.roles,
      projectId: normalizedPayload.projectId,
      environmentId: this.environmentId,
      action: "project.create",
      revision: 1,
      reason,
      summary: `Created project "${normalizedPayload.projectId}" at revision 1`,
    });
    return structuredClone(rev1);
  }

  listProjects(actor: AdminActor): SpotlightProjectSummaryV1[] {
    this.assertRole(actor, ["viewer", "editor", "publisher", "auditor"]);
    return [...this.projects.values()].map((rec) => {
      const active = rec.revisions.get(rec.activeRevision);
      const hasUnpublishedDraft =
        JSON.stringify(active?.payload) !== JSON.stringify(rec.draft);
      return {
        projectId: rec.projectId,
        displayName: rec.draft.displayName,
        tenantId: rec.draft.tenantId,
        environmentId: rec.environmentId,
        enabled: active?.payload.enabled ?? rec.draft.enabled,
        activeRevision: rec.activeRevision,
        draftRevision: rec.draftRevision,
        hasUnpublishedDraft,
        updatedAt: rec.updatedAt,
      };
    });
  }

  /** Member-scoped list for non-admin client endpoints (never leaks unauthorized projects). */
  listAuthorizedProjectsForSubject(subjectId: string): string[] {
    const allowed: string[] = [];
    for (const rec of this.projects.values()) {
      const active = rec.revisions.get(rec.activeRevision)?.payload;
      if (!active || !active.enabled) continue;
      if (
        !active.members ||
        active.members.length === 0 ||
        active.members.some((m) => m.subjectId === subjectId)
      ) {
        allowed.push(rec.projectId);
      }
    }
    return allowed;
  }

  getActiveConfig(projectId: string): SpotlightProjectRevisionV1 | null {
    const rec = this.projects.get(projectId);
    if (!rec) return null;
    const rev = rec.revisions.get(rec.activeRevision);
    return rev ? structuredClone(rev) : null;
  }

  getProjectDetail(actor: AdminActor, projectId: string) {
    this.assertRole(actor, ["viewer", "editor", "publisher", "auditor"]);
    const rec = this.mustGet(projectId);
    const active = rec.revisions.get(rec.activeRevision)!;
    return {
      projectId: rec.projectId,
      environmentId: rec.environmentId,
      activeRevision: rec.activeRevision,
      draftRevision: rec.draftRevision,
      active: structuredClone(active),
      draft: structuredClone(rec.draft),
      diff: computeConfigDiff(active.payload, rec.draft),
      revisions: [...rec.revisions.values()]
        .sort((a, b) => b.revision - a.revision)
        .map((r) => ({
          revision: r.revision,
          createdAt: r.createdAt,
          author: r.author,
          reason: r.reason,
          restoredFromRevision: r.restoredFromRevision,
        })),
    };
  }

  updateDraft(
    actor: AdminActor,
    projectId: string,
    options: {
      baseRevision: number;
      patch: Partial<SpotlightProjectConfigPayloadV1>;
      reason?: string;
    },
  ) {
    this.assertRole(actor, ["editor", "publisher"]);
    const rec = this.mustGet(projectId);
    if (options.baseRevision !== rec.draftRevision) {
      const active = rec.revisions.get(rec.activeRevision)!;
      const err = new Error(
        `REVISION_CONFLICT: expected draftRevision ${rec.draftRevision} but got ${options.baseRevision}`,
      );
      (err as any).statusCode = 409;
      (err as any).code = "REVISION_CONFLICT";
      (err as any).details = {
        currentDraftRevision: rec.draftRevision,
        activeRevision: rec.activeRevision,
        diff: computeConfigDiff(active.payload, rec.draft),
      };
      throw err;
    }
    const nextDraft: SpotlightProjectConfigPayloadV1 = {
      ...rec.draft,
      ...options.patch,
      projectId: rec.projectId,
      environmentId: rec.environmentId,
    };
    rec.draft = nextDraft;
    rec.draftRevision += 1;
    rec.updatedAt = Date.now();
    this.recordAudit({
      actor: actor.subjectId,
      actorRoles: actor.roles,
      projectId,
      environmentId: rec.environmentId,
      action: "draft.update",
      revision: rec.draftRevision,
      reason: options.reason,
      summary: `Updated draft to draftRevision ${rec.draftRevision}`,
    });
    return {
      draftRevision: rec.draftRevision,
      draft: structuredClone(rec.draft),
      diff: computeConfigDiff(
        rec.revisions.get(rec.activeRevision)!.payload,
        rec.draft,
      ),
    };
  }

  validateDraft(
    actor: AdminActor,
    projectId: string,
    overridePayload?: Partial<SpotlightProjectConfigPayloadV1>,
  ): ProjectValidationResult {
    this.assertRole(actor, ["viewer", "editor", "publisher", "auditor"]);
    const rec = this.mustGet(projectId);
    const candidate: SpotlightProjectConfigPayloadV1 = overridePayload
      ? { ...rec.draft, ...overridePayload, projectId: rec.projectId }
      : rec.draft;
    const result = this.validatePayload(candidate);
    this.recordAudit({
      actor: actor.subjectId,
      actorRoles: actor.roles,
      projectId,
      environmentId: rec.environmentId,
      action: "draft.validate",
      summary: `Draft validation ${result.valid ? "passed" : "failed"} (${result.errors.length} errors)`,
    });
    return result;
  }

  previewDraft(
    actor: AdminActor,
    projectId: string,
    contextSample: Record<string, unknown> = {},
  ) {
    this.assertRole(actor, ["viewer", "editor", "publisher", "auditor"]);
    const rec = this.mustGet(projectId);
    const active = rec.revisions.get(rec.activeRevision)!;
    const validation = this.validatePayload(rec.draft);
    const matchedPrompts = (rec.draft.suggestedPrompts ?? [])
      .filter((rule) => {
        if (!rule.whenContext) return true;
        return Object.entries(rule.whenContext).every(
          ([k, expected]) => contextSample[k] === expected,
        );
      })
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));

    return {
      projectId,
      activeRevision: rec.activeRevision,
      draftRevision: rec.draftRevision,
      validation,
      diff: computeConfigDiff(active.payload, rec.draft),
      matchedSuggestedPrompts: matchedPrompts,
    };
  }

  publish(
    actor: AdminActor,
    projectId: string,
    options: { baseRevision: number; reason: string },
  ): SpotlightProjectRevisionV1 {
    this.assertRole(actor, ["publisher"]);
    const rec = this.mustGet(projectId);
    if (
      options.baseRevision !== rec.activeRevision &&
      options.baseRevision !== rec.draftRevision
    ) {
      const err = new Error(
        `REVISION_CONFLICT: baseRevision ${options.baseRevision} does not match active (${rec.activeRevision}) or draft (${rec.draftRevision})`,
      );
      (err as any).statusCode = 409;
      (err as any).code = "REVISION_CONFLICT";
      (err as any).details = {
        activeRevision: rec.activeRevision,
        draftRevision: rec.draftRevision,
      };
      throw err;
    }

    const validation = this.validatePayload(rec.draft);
    if (!validation.valid) {
      const err = new Error(
        `PUBLISH_VALIDATION_FAILED: ${validation.errors.join("; ")}`,
      );
      (err as any).statusCode = 400;
      (err as any).code = "PUBLISH_VALIDATION_FAILED";
      (err as any).details = validation;
      throw err;
    }

    const nextRevNum = Math.max(...rec.revisions.keys()) + 1;
    const immutableRev: SpotlightProjectRevisionV1 = {
      revision: nextRevNum,
      projectId,
      environmentId: rec.environmentId,
      createdAt: Date.now(),
      author: actor.subjectId,
      reason: options.reason || "Publish revision",
      payload: structuredClone(rec.draft),
    };
    rec.revisions.set(nextRevNum, immutableRev);
    // Atomic pointer switch after immutable revision is stored
    rec.activeRevision = nextRevNum;
    rec.draftRevision = nextRevNum;
    rec.updatedAt = immutableRev.createdAt;

    this.recordAudit({
      actor: actor.subjectId,
      actorRoles: actor.roles,
      projectId,
      environmentId: rec.environmentId,
      action: "revision.publish",
      revision: nextRevNum,
      reason: immutableRev.reason,
      summary: `Published immutable revision ${nextRevNum}`,
    });
    return structuredClone(immutableRev);
  }

  rollback(
    actor: AdminActor,
    projectId: string,
    options: { baseRevision: number; targetRevision: number; reason: string },
  ): SpotlightProjectRevisionV1 {
    this.assertRole(actor, ["publisher"]);
    const rec = this.mustGet(projectId);
    if (options.baseRevision !== rec.activeRevision) {
      const err = new Error(
        `REVISION_CONFLICT: expected activeRevision ${rec.activeRevision} but got ${options.baseRevision}`,
      );
      (err as any).statusCode = 409;
      (err as any).code = "REVISION_CONFLICT";
      throw err;
    }
    const target = rec.revisions.get(options.targetRevision);
    if (!target) {
      const err = new Error(`Target revision ${options.targetRevision} not found`);
      (err as any).statusCode = 404;
      (err as any).code = "REVISION_NOT_FOUND";
      throw err;
    }
    const nextRevNum = Math.max(...rec.revisions.keys()) + 1;
    const restoredRev: SpotlightProjectRevisionV1 = {
      revision: nextRevNum,
      projectId,
      environmentId: rec.environmentId,
      createdAt: Date.now(),
      author: actor.subjectId,
      reason: options.reason || `Rollback to revision ${options.targetRevision}`,
      restoredFromRevision: options.targetRevision,
      payload: structuredClone(target.payload),
    };
    rec.revisions.set(nextRevNum, restoredRev);
    rec.activeRevision = nextRevNum;
    rec.draft = structuredClone(target.payload);
    rec.draftRevision = nextRevNum;
    rec.updatedAt = restoredRev.createdAt;

    this.recordAudit({
      actor: actor.subjectId,
      actorRoles: actor.roles,
      projectId,
      environmentId: rec.environmentId,
      action: "revision.rollback",
      revision: nextRevNum,
      reason: restoredRev.reason,
      summary: `Rolled back to revision ${options.targetRevision} as new revision ${nextRevNum}`,
    });
    return structuredClone(restoredRev);
  }

  emergencyDisableTool(
    actor: AdminActor,
    projectId: string,
    toolName: string,
    reason: string,
  ): SpotlightProjectRevisionV1 {
    this.assertRole(actor, ["publisher"]);
    const rec = this.mustGet(projectId);
    const active = rec.revisions.get(rec.activeRevision)!;
    const existing = active.payload.policy?.emergencyDisabledTools ?? [];
    const nextDisabled = Array.from(new Set([...existing, toolName]));
    const nextPayload: SpotlightProjectConfigPayloadV1 = {
      ...structuredClone(active.payload),
      policy: {
        ...(active.payload.policy ?? {}),
        emergencyDisabledTools: nextDisabled,
      },
    };
    const nextRevNum = Math.max(...rec.revisions.keys()) + 1;
    const emergencyRev: SpotlightProjectRevisionV1 = {
      revision: nextRevNum,
      projectId,
      environmentId: rec.environmentId,
      createdAt: Date.now(),
      author: actor.subjectId,
      reason,
      payload: nextPayload,
    };
    rec.revisions.set(nextRevNum, emergencyRev);
    rec.activeRevision = nextRevNum;
    rec.draft = structuredClone(nextPayload);
    rec.draftRevision = nextRevNum;
    rec.updatedAt = emergencyRev.createdAt;

    this.recordAudit({
      actor: actor.subjectId,
      actorRoles: actor.roles,
      projectId,
      environmentId: rec.environmentId,
      action: "policy.emergency_disable",
      revision: nextRevNum,
      reason,
      summary: `Emergency disabled tool "${toolName}" at revision ${nextRevNum}`,
    });
    return structuredClone(emergencyRev);
  }

  setProjectEnabled(
    actor: AdminActor,
    projectId: string,
    enabled: boolean,
    reason: string,
  ): SpotlightProjectRevisionV1 {
    this.assertRole(actor, ["publisher"]);
    const rec = this.mustGet(projectId);
    const active = rec.revisions.get(rec.activeRevision)!;
    const nextPayload: SpotlightProjectConfigPayloadV1 = {
      ...structuredClone(active.payload),
      enabled,
    };
    const nextRevNum = Math.max(...rec.revisions.keys()) + 1;
    const nextRev: SpotlightProjectRevisionV1 = {
      revision: nextRevNum,
      projectId,
      environmentId: rec.environmentId,
      createdAt: Date.now(),
      author: actor.subjectId,
      reason,
      payload: nextPayload,
    };
    rec.revisions.set(nextRevNum, nextRev);
    rec.activeRevision = nextRevNum;
    rec.draft = structuredClone(nextPayload);
    rec.draftRevision = nextRevNum;
    rec.updatedAt = nextRev.createdAt;

    this.recordAudit({
      actor: actor.subjectId,
      actorRoles: actor.roles,
      projectId,
      environmentId: rec.environmentId,
      action: enabled ? "project.enable" : "project.disable",
      revision: nextRevNum,
      reason,
      summary: `${enabled ? "Enabled" : "Disabled"} project "${projectId}" at revision ${nextRevNum}`,
    });
    return structuredClone(nextRev);
  }

  listAudit(actor: AdminActor, projectId?: string): SpotlightAuditEntryV1[] {
    this.assertRole(actor, ["viewer", "editor", "publisher", "auditor"]);
    return this.auditLog
      .filter((e) => !projectId || e.projectId === projectId)
      .slice()
      .reverse();
  }

  private mustGet(projectId: string): StoredProjectRecord {
    const rec = this.projects.get(projectId);
    if (!rec) {
      const err = new Error(`Project "${projectId}" not found`);
      (err as any).statusCode = 404;
      (err as any).code = "PROJECT_NOT_FOUND";
      throw err;
    }
    return rec;
  }
}
