import {
  deriveToolTier,
  type FrontendToolDescriptorV1,
  type SpotlightProjectPolicyV1,
  type SpotlightTurnPolicy,
} from "@inupedia/spotlight-protocol";

export type SpotlightPolicyDecision =
  | { action: "allow" }
  | { action: "require_approval"; reason: string }
  | { action: "deny"; reason: string };

/**
 * Server-authoritative Tool policy.
 *
 * The browser may tighten policy (`deniedToolNames`, `approvalMode: "always"`),
 * or pre-approve non-risky tools when `approvalMode === "always"`, but it can
 * NEVER downgrade risk or pre-approve risky (`mutate` / `external` / `high` /
 * `requiresConfirmation`) tools via the turn request payload. Risky tools must
 * go through call-bound approval.
 *
 * In 1.2+, project-level `emergencyDisabledTools`, role restrictions, and
 * `forceConfirmation` overrides are evaluated on every dispatch & approval.
 */
export class SpotlightPolicyEngine {
  evaluate(
    tool: FrontendToolDescriptorV1,
    policy: SpotlightTurnPolicy | undefined,
    projectPolicy?: SpotlightProjectPolicyV1,
    callerRoles?: readonly string[],
  ): SpotlightPolicyDecision {
    if (projectPolicy?.emergencyDisabledTools?.includes(tool.name)) {
      return {
        action: "deny",
        reason: `Tool "${tool.name}" is emergency-disabled by project policy`,
      };
    }

    const override = projectPolicy?.toolOverrides?.find(
      (ov) => ov.toolName === tool.name,
    );
    if (override?.disabled) {
      return {
        action: "deny",
        reason: `Tool "${tool.name}" is disabled by project policy`,
      };
    }
    if (override?.allowedRoles && override.allowedRoles.length > 0) {
      const roles = callerRoles ?? [];
      const permitted = override.allowedRoles.some((r) => roles.includes(r));
      if (!permitted) {
        return {
          action: "deny",
          reason: `Caller lacks required role(s) [${override.allowedRoles.join(", ")}] for tool "${tool.name}"`,
        };
      }
    }

    const approved = new Set(policy?.approvedToolNames ?? []);
    const denied = new Set(policy?.deniedToolNames ?? []);
    if (denied.has(tool.name)) {
      return { action: "deny", reason: "Tool is denied by the Turn policy" };
    }

    const risky =
      deriveToolTier(tool) === "mutate" ||
      tool.sideEffect === "external" ||
      tool.riskLevel === "high" ||
      tool.requiresConfirmation === true ||
      override?.forceConfirmation === true;
    const mode =
      policy?.approvalMode ?? projectPolicy?.defaultApprovalMode ?? "on_risk";

    if (risky && mode === "never") {
      return {
        action: "deny",
        reason: "Risky Tool cannot run because this Turn disables approvals",
      };
    }
    if (risky) {
      return {
        action: "require_approval",
        reason: override?.forceConfirmation
          ? "Tool requires confirmation under project policy"
          : "Tool can change external state or declares high risk",
      };
    }

    if (approved.has(tool.name)) return { action: "allow" };

    if (mode === "always") {
      return {
        action: "require_approval",
        reason: "Turn policy requires approval for every Tool",
      };
    }
    return { action: "allow" };
  }
}
