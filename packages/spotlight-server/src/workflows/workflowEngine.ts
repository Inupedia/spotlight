import {
  validateSpotlightWorkflowDefinition,
  type SpotlightWorkflowConditionRuleV1,
  type SpotlightWorkflowDefinitionV1,
  type SpotlightWorkflowValueRef,
} from "@inupedia/spotlight-protocol";

export interface WorkflowToolInvocationResult {
  success: boolean;
  output?: unknown;
  error?: string;
  errorCode?: string;
  denied?: boolean;
}

export interface WorkflowAskResult {
  selected?: string[];
  customText?: string;
  cancelled?: boolean;
}

export interface ExecuteWorkflowOptions {
  workflow: SpotlightWorkflowDefinitionV1;
  inputs: Record<string, unknown>;
  signal?: AbortSignal;
  /** Checks tool authorization & dispatches to the single declared target side (`browser` or `server`). */
  invokeTool: (request: {
    stepId: string;
    tool: string;
    target?: "browser" | "server" | "mcp";
    args: Record<string, unknown>;
    signal?: AbortSignal;
  }) => Promise<WorkflowToolInvocationResult>;
  askUser: (request: {
    stepId: string;
    question: string;
    header?: string;
    options?: Array<{ label: string; description?: string; value?: string }>;
    multiSelect?: boolean;
    signal?: AbortSignal;
  }) => Promise<WorkflowAskResult>;
  knownTools?: ReadonlySet<string>;
}

export interface ExecuteWorkflowOutcome {
  status: "completed" | "stopped" | "failed" | "timed_out" | "cancelled";
  stepsExecuted: string[];
  stepOutputs: Record<string, unknown>;
  finalOutput?: Record<string, unknown>;
  summary?: string;
  error?: { code: string; message: string; stepId?: string };
}

function getByDotPath(obj: unknown, path: string): unknown {
  if (obj === null || obj === undefined) return undefined;
  const parts = path.split(".").filter(Boolean);
  let cur: unknown = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function resolveRef(
  ref: SpotlightWorkflowValueRef | undefined,
  inputs: Record<string, unknown>,
  stepOutputs: Record<string, unknown>,
): unknown {
  if (ref === null || ref === undefined || typeof ref !== "object") {
    return ref;
  }
  if ("$input" in ref) {
    return inputs[ref.$input];
  }
  if ("$step" in ref) {
    return getByDotPath(stepOutputs[ref.$step], ref.path);
  }
  return undefined;
}

function evaluateCondition(
  rule: SpotlightWorkflowConditionRuleV1,
  inputs: Record<string, unknown>,
  stepOutputs: Record<string, unknown>,
): boolean {
  const left = resolveRef(rule.left, inputs, stepOutputs);
  const right = Array.isArray(rule.right)
    ? rule.right
    : resolveRef(rule.right as SpotlightWorkflowValueRef | undefined, inputs, stepOutputs);

  switch (rule.op) {
    case "exists":
      return left !== undefined && left !== null && left !== "";
    case "not_exists":
      return left === undefined || left === null || left === "";
    case "eq":
      return left === right;
    case "neq":
      return left !== right;
    case "gt":
      return typeof left === "number" && typeof right === "number" && left > right;
    case "gte":
      return typeof left === "number" && typeof right === "number" && left >= right;
    case "lt":
      return typeof left === "number" && typeof right === "number" && left < right;
    case "lte":
      return typeof left === "number" && typeof right === "number" && left <= right;
    case "in":
      return Array.isArray(right) && right.includes(left as never);
    default:
      return false;
  }
}

/**
 * Bounded, script-free declarative workflow runner for Spotlight 1.2 (T18).
 * - Rejects invalid/cyclic/out-of-bounds workflows before execution.
 * - Immediately stops dependent steps on user denial, permission failure, not_ready, cancellation, or timeout.
 * - Never silently retries failed writes or switches execution side after failure.
 */
export async function executeBoundedWorkflow(
  options: ExecuteWorkflowOptions,
): Promise<ExecuteWorkflowOutcome> {
  const { workflow, inputs, signal } = options;
  const validation = validateSpotlightWorkflowDefinition(workflow, {
    knownTools: options.knownTools,
  });
  if (!validation.valid) {
    return {
      status: "failed",
      stepsExecuted: [],
      stepOutputs: {},
      error: {
        code: "WORKFLOW_REJECTED",
        message: validation.issues.map((i) => i.message).join("; "),
      },
    };
  }

  const byId = new Map(workflow.steps.map((s) => [s.id, s]));
  const indexById = new Map(workflow.steps.map((s, idx) => [s.id, idx]));
  const stepOutputs: Record<string, unknown> = {};
  const stepsExecuted: string[] = [];
  const deadline = Date.now() + workflow.timeoutMs;

  let currentId: string | undefined = workflow.entryStepId;

  while (currentId) {
    if (signal?.aborted) {
      return {
        status: "cancelled",
        stepsExecuted,
        stepOutputs,
        error: { code: "CANCELLED", message: "Workflow was cancelled." },
      };
    }
    if (Date.now() > deadline) {
      return {
        status: "timed_out",
        stepsExecuted,
        stepOutputs,
        error: {
          code: "WORKFLOW_TIMEOUT",
          message: `Workflow "${workflow.id}" exceeded ${workflow.timeoutMs}ms timeout.`,
          stepId: currentId,
        },
      };
    }
    if (stepsExecuted.length >= workflow.maxSteps) {
      return {
        status: "failed",
        stepsExecuted,
        stepOutputs,
        error: {
          code: "WORKFLOW_MAX_STEPS_EXCEEDED",
          message: `Workflow "${workflow.id}" exceeded maxSteps (${workflow.maxSteps}).`,
          stepId: currentId,
        },
      };
    }

    const step = byId.get(currentId);
    if (!step) {
      return {
        status: "failed",
        stepsExecuted,
        stepOutputs,
        error: {
          code: "WORKFLOW_INVALID_STEP",
          message: `Unknown step "${currentId}".`,
          stepId: currentId,
        },
      };
    }
    stepsExecuted.push(step.id);
    const linearNext = workflow.steps[(indexById.get(step.id) ?? 0) + 1]?.id;

    if (step.kind === "finish") {
      const finalOutput: Record<string, unknown> = {};
      for (const [k, ref] of Object.entries(step.output ?? {})) {
        finalOutput[k] = resolveRef(ref, inputs, stepOutputs);
      }
      return {
        status: "completed",
        stepsExecuted,
        stepOutputs,
        finalOutput,
        summary: step.summary,
      };
    }

    if (step.kind === "condition") {
      const branch = evaluateCondition(step.when, inputs, stepOutputs);
      stepOutputs[step.id] = { matched: branch };
      currentId = branch ? step.then : step.else;
      continue;
    }

    if (step.kind === "ask") {
      let dynamicOptions = step.options;
      if (!dynamicOptions && step.optionsFrom) {
        const rawList = getByDotPath(
          stepOutputs[step.optionsFrom.$step],
          step.optionsFrom.path,
        );
        if (Array.isArray(rawList)) {
          const labelField = step.optionsFrom.labelField ?? "name";
          const valueField = step.optionsFrom.valueField ?? "id";
          dynamicOptions = rawList
            .filter((item) => item && typeof item === "object")
            .slice(0, 12)
            .map((item) => {
              const rec = item as Record<string, unknown>;
              return {
                label: String(rec[labelField] ?? rec[valueField] ?? ""),
                value: String(rec[valueField] ?? rec[labelField] ?? ""),
              };
            });
        }
      }
      const answer = await options.askUser({
        stepId: step.id,
        question: step.question,
        header: step.header,
        options: dynamicOptions,
        multiSelect: step.multiSelect,
        signal,
      });
      if (answer.cancelled) {
        return {
          status: "stopped",
          stepsExecuted,
          stepOutputs,
          error: {
            code: "USER_CANCELLED",
            message: "User cancelled workflow question.",
            stepId: step.id,
          },
        };
      }
      stepOutputs[step.id] = {
        selected: answer.selected ?? [],
        firstSelected: answer.selected?.[0] ?? answer.customText ?? "",
        customText: answer.customText,
      };
      currentId = step.next ?? linearNext;
      continue;
    }

    if (step.kind === "tool") {
      const resolvedArgs: Record<string, unknown> = {};
      for (const [argName, ref] of Object.entries(step.args ?? {})) {
        resolvedArgs[argName] = resolveRef(ref, inputs, stepOutputs);
      }
      const res = await options.invokeTool({
        stepId: step.id,
        tool: step.tool,
        target: step.target,
        args: resolvedArgs,
        signal,
      });
      if (!res.success) {
        // Denial, permission error, not_ready, or unrecoverable failure MUST immediately halt dependent steps!
        if (
          res.denied ||
          res.errorCode === "TOOL_APPROVAL_REQUIRED" ||
          res.errorCode === "TOOL_POLICY_DENIED" ||
          res.errorCode === "PROJECT_FORBIDDEN" ||
          res.errorCode === "not_ready" ||
          !step.onError
        ) {
          return {
            status: res.denied ? "stopped" : "failed",
            stepsExecuted,
            stepOutputs,
            error: {
              code: res.errorCode ?? (res.denied ? "USER_DENIED" : "STEP_FAILED"),
              message:
                res.error ?? `Workflow tool step "${step.id}" (${step.tool}) failed.`,
              stepId: step.id,
            },
          };
        }
        stepOutputs[step.id] = { error: res.error, errorCode: res.errorCode };
        currentId = step.onError;
        continue;
      }
      stepOutputs[step.id] = res.output ?? {};
      currentId = step.next ?? linearNext;
    }
  }

  return {
    status: "completed",
    stepsExecuted,
    stepOutputs,
  };
}
