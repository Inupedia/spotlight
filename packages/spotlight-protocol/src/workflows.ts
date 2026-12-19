/**
 * Declarative, bounded workflow definitions for Spotlight 1.2+.
 * Workflows never allow arbitrary scripts: arguments may only reference declared
 * workflow inputs or bounded output fields from preceding steps.
 */

export type SpotlightWorkflowStepKind = "tool" | "ask" | "condition" | "finish";

export interface SpotlightWorkflowInputSpec {
  type: "string" | "number" | "integer" | "boolean" | "array" | "object";
  description?: string;
  required?: boolean;
  enum?: readonly (string | number | boolean)[];
  default?: unknown;
}

export type SpotlightWorkflowValueRef =
  | string
  | number
  | boolean
  | null
  | { $input: string }
  | { $step: string; path: string };

export interface SpotlightWorkflowToolStepV1 {
  id: string;
  kind: "tool";
  tool: string;
  /** Optional explicit execution side; cross-side duplicate tool names must pick one. */
  target?: "browser" | "server" | "mcp";
  /** Declarative argument mapping using literals, `$input`, or `$step` references. */
  args?: Record<string, SpotlightWorkflowValueRef>;
  /** Next step ID on success; omit to advance linearly. */
  next?: string;
  /** Optional step ID when the tool returns an explicit recoverable empty/not_found result. */
  onError?: string;
  /** Disallow automatic retries for side-effecting steps. */
  allowRetry?: false;
}

export interface SpotlightWorkflowAskStepV1 {
  id: string;
  kind: "ask";
  question: string;
  header?: string;
  /** Optional reference to an array of candidate items from a previous step. */
  optionsFrom?: { $step: string; path: string; labelField?: string; valueField?: string };
  options?: Array<{ label: string; description?: string; value?: string }>;
  multiSelect?: boolean;
  next?: string;
}

export interface SpotlightWorkflowConditionRuleV1 {
  left: SpotlightWorkflowValueRef;
  op: "eq" | "neq" | "exists" | "not_exists" | "gt" | "gte" | "lt" | "lte" | "in";
  right?: SpotlightWorkflowValueRef | readonly (string | number | boolean)[];
}

export interface SpotlightWorkflowConditionStepV1 {
  id: string;
  kind: "condition";
  when: SpotlightWorkflowConditionRuleV1;
  then: string;
  else: string;
}

export interface SpotlightWorkflowFinishStepV1 {
  id: string;
  kind: "finish";
  summary?: string;
  output?: Record<string, SpotlightWorkflowValueRef>;
}

export type SpotlightWorkflowStepV1 =
  | SpotlightWorkflowToolStepV1
  | SpotlightWorkflowAskStepV1
  | SpotlightWorkflowConditionStepV1
  | SpotlightWorkflowFinishStepV1;

export interface SpotlightWorkflowDefinitionV1 {
  id: string;
  name: string;
  description: string;
  version?: string;
  entryStepId: string;
  maxSteps: number;
  timeoutMs: number;
  inputs?: Record<string, SpotlightWorkflowInputSpec>;
  steps: SpotlightWorkflowStepV1[];
}

export interface SpotlightWorkflowValidationIssue {
  code:
    | "WORKFLOW_EMPTY_STEPS"
    | "WORKFLOW_DUPLICATE_STEP_ID"
    | "WORKFLOW_MISSING_ENTRY"
    | "WORKFLOW_INVALID_TARGET_STEP"
    | "WORKFLOW_UNREACHABLE_STEP"
    | "WORKFLOW_CYCLE_DETECTED"
    | "WORKFLOW_INVALID_BOUNDS"
    | "WORKFLOW_MISSING_TOOL"
    | "WORKFLOW_INVALID_REF";
  stepId?: string;
  message: string;
}

export function validateSpotlightWorkflowDefinition(
  workflow: SpotlightWorkflowDefinitionV1,
  options?: {
    knownTools?: ReadonlySet<string>;
    maxAllowedSteps?: number;
    maxAllowedTimeoutMs?: number;
  },
): { valid: boolean; issues: SpotlightWorkflowValidationIssue[] } {
  const issues: SpotlightWorkflowValidationIssue[] = [];
  const maxAllowedSteps = options?.maxAllowedSteps ?? 32;
  const maxAllowedTimeoutMs = options?.maxAllowedTimeoutMs ?? 300_000;

  if (!Number.isInteger(workflow.maxSteps) || workflow.maxSteps < 1 || workflow.maxSteps > maxAllowedSteps) {
    issues.push({
      code: "WORKFLOW_INVALID_BOUNDS",
      message: `workflow.maxSteps must be an integer between 1 and ${maxAllowedSteps}`,
    });
  }
  if (!Number.isFinite(workflow.timeoutMs) || workflow.timeoutMs < 100 || workflow.timeoutMs > maxAllowedTimeoutMs) {
    issues.push({
      code: "WORKFLOW_INVALID_BOUNDS",
      message: `workflow.timeoutMs must be between 100ms and ${maxAllowedTimeoutMs}ms`,
    });
  }
  if (!Array.isArray(workflow.steps) || workflow.steps.length === 0) {
    issues.push({
      code: "WORKFLOW_EMPTY_STEPS",
      message: "workflow.steps must contain at least one step",
    });
    return { valid: false, issues };
  }

  const byId = new Map<string, SpotlightWorkflowStepV1>();
  const indexById = new Map<string, number>();
  workflow.steps.forEach((step, idx) => {
    if (!step.id || byId.has(step.id)) {
      issues.push({
        code: "WORKFLOW_DUPLICATE_STEP_ID",
        stepId: step.id,
        message: `Duplicate or empty step id "${step.id}"`,
      });
      return;
    }
    byId.set(step.id, step);
    indexById.set(step.id, idx);
  });

  if (!byId.has(workflow.entryStepId)) {
    issues.push({
      code: "WORKFLOW_MISSING_ENTRY",
      message: `entryStepId "${workflow.entryStepId}" does not match any step`,
    });
    return { valid: false, issues };
  }

  const declaredInputs = new Set(Object.keys(workflow.inputs ?? {}));
  const edges = new Map<string, string[]>();

  const checkRef = (stepId: string, ref: unknown) => {
    if (!ref || typeof ref !== "object" || Array.isArray(ref)) return;
    const obj = ref as Record<string, unknown>;
    if ("$input" in obj) {
      if (typeof obj.$input !== "string" || (declaredInputs.size > 0 && !declaredInputs.has(obj.$input))) {
        issues.push({
          code: "WORKFLOW_INVALID_REF",
          stepId,
          message: `Step "${stepId}" references undeclared workflow input "${String(obj.$input)}"`,
        });
      }
    } else if ("$step" in obj) {
      if (typeof obj.$step !== "string" || !byId.has(obj.$step)) {
        issues.push({
          code: "WORKFLOW_INVALID_REF",
          stepId,
          message: `Step "${stepId}" references unknown step "${String(obj.$step)}"`,
        });
      }
      if (typeof obj.path !== "string" || !obj.path.trim()) {
        issues.push({
          code: "WORKFLOW_INVALID_REF",
          stepId,
          message: `Step "${stepId}" $step reference must include a non-empty path`,
        });
      }
    }
  };

  for (let i = 0; i < workflow.steps.length; i += 1) {
    const step = workflow.steps[i]!;
    const nextIds: string[] = [];
    const linearNext = workflow.steps[i + 1]?.id;

    if (step.kind === "tool") {
      if (!step.tool?.trim()) {
        issues.push({
          code: "WORKFLOW_MISSING_TOOL",
          stepId: step.id,
          message: `Tool step "${step.id}" must declare a tool name`,
        });
      } else if (options?.knownTools && !options.knownTools.has(step.tool)) {
        issues.push({
          code: "WORKFLOW_MISSING_TOOL",
          stepId: step.id,
          message: `Tool step "${step.id}" references unknown tool "${step.tool}"`,
        });
      }
      for (const value of Object.values(step.args ?? {})) {
        checkRef(step.id, value);
      }
      const target = step.next ?? linearNext;
      if (target) nextIds.push(target);
      if (step.onError) nextIds.push(step.onError);
    } else if (step.kind === "ask") {
      if (step.optionsFrom) checkRef(step.id, step.optionsFrom);
      const target = step.next ?? linearNext;
      if (target) nextIds.push(target);
    } else if (step.kind === "condition") {
      checkRef(step.id, step.when.left);
      checkRef(step.id, step.when.right);
      nextIds.push(step.then, step.else);
    } else if (step.kind === "finish") {
      for (const value of Object.values(step.output ?? {})) {
        checkRef(step.id, value);
      }
    }

    for (const target of nextIds) {
      if (!byId.has(target)) {
        issues.push({
          code: "WORKFLOW_INVALID_TARGET_STEP",
          stepId: step.id,
          message: `Step "${step.id}" transitions to unknown step "${target}"`,
        });
      }
    }
    edges.set(step.id, nextIds.filter((id) => byId.has(id)));
  }

  // Reachability and cycle detection (DFS 3-color)
  const color = new Map<string, 0 | 1 | 2>();
  const dfs = (id: string) => {
    color.set(id, 1);
    for (const next of edges.get(id) ?? []) {
      const state = color.get(next) ?? 0;
      if (state === 1) {
        issues.push({
          code: "WORKFLOW_CYCLE_DETECTED",
          stepId: id,
          message: `Cycle detected involving step "${id}" -> "${next}"`,
        });
      } else if (state === 0) {
        dfs(next);
      }
    }
    color.set(id, 2);
  };
  dfs(workflow.entryStepId);

  for (const step of workflow.steps) {
    if (!color.has(step.id)) {
      issues.push({
        code: "WORKFLOW_UNREACHABLE_STEP",
        stepId: step.id,
        message: `Step "${step.id}" is unreachable from entryStepId "${workflow.entryStepId}"`,
      });
    }
  }

  return { valid: issues.length === 0, issues };
}
