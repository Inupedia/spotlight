import {
  computeActiveToolDelta,
  executeSpotlightTurnStream,
} from "@inupedia/spotlight-client";
import type {
  HostToolEffect,
  SpotlightMemoryDecision,
  SpotlightRunStatus,
  SpotlightRunSummary,
  SpotlightTurnEvent,
  SpotlightToolCallItem,
  SpotlightKnowledgeSearchItem,
  ToolSideEffectV1,
} from "@inupedia/spotlight-protocol";
import { useAgentSessionStore } from "../session/agentSession.js";
import { useSpotlightMemoryPreferenceStore } from "../store/memoryPreferenceStore.js";
import { useSpotlightModelStore } from "../store/modelStore.js";
import { useSpotlightRuntimeStore } from "../store/runtimeStore.js";
import { SPOTLIGHT_PIPELINE_STEP_IDS } from "../store/pipeline/constants.js";
import {
  isLoopPlanningChunk,
  splitIntentStepContent,
} from "../store/pipeline/displayText.js";
import {
  resolveToolLane,
  toolLaneStepId,
  toolLaneStepLabel,
} from "../store/pipeline/toolLane.js";
import type { HandlerApi } from "../store/pipeline/types.js";
import type { AgentStep, AgentStepToolCall } from "../store/types.js";
import type { SpotlightExecutionEvent } from "../store/runtime/types.js";
import { nextTick } from "vue";
import {
  getSpotlightAppClient,
  getSpotlightConfig,
  resolveConfiguredStaticTools,
} from "../plugin.js";
import {
  collectActiveToolDescriptors,
  composeEffectiveUiContext,
  resolveCurrentSpotlightScope,
  withSpotlightScope,
  type SpotlightScope,
} from "../runtime/dynamicScope.js";
import {
  ensureHostToolsManifest,
  executeRemoteHostTool,
} from "./hostToolRunner.js";
import { getSpotlightProjectId } from "./httpConfig.js";
import { ensureSpotlightMeta } from "./meta.js";
import type { SpotlightPipelineRunOutcome } from "./types.js";

const activeRunBySignal = new WeakMap<AbortSignal, string>();

export interface SpotlightPipelineRunOptions {
  forceMemoryRefresh?: boolean;
  interactionMode?: "text" | "voice";
  scope?: SpotlightScope;
  onVoiceSentence?: (sentence: {
    index: number;
    text: string;
    generation?: number;
  }) => void;
}

type RemoteRunEvent =
  | SpotlightExecutionEvent
  | {
      type: "host_action_request";
      at: number;
      iteration: number;
      request: {
        correlationId: string;
        call: {
          id: string;
          name: string;
          input: Record<string, unknown>;
          displayName: string;
        };
        hostEffect?: HostToolEffect;
        /** >1 means the server is re-sending this call after a lost connection. */
        dispatch?: number;
      };
    }
  | {
      type: "run_status";
      at: number;
      runId: string;
      status: SpotlightRunStatus;
      detail?: string;
    }
  | {
      type: "run_completed";
      at: number;
      runId: string;
      turnId: string;
      assistantReply: string | null;
      commandName: string | null;
      stopReason: string;
      failureClass: string | null;
      elapsedMs: number;
      summary?: SpotlightRunSummary;
      memoryReplay?: {
        source: "exact" | "semantic" | "session";
        entryId: string;
        replayedAt: number;
        kind: string;
      };
      memoryDecision?: SpotlightMemoryDecision;
      sessionPatch?: Partial<
        import("@inupedia/spotlight-protocol").SpotlightSessionState
      >;
    }
  | {
      type: "memory_decision";
      at: number;
      turnId: string;
      decision: SpotlightMemoryDecision;
    }
  | {
      type: "run_error";
      at: number;
      runId: string;
      error: string;
    }
  | {
      type: "ping";
      at: number;
    }
  | {
      type: "skill_permission_request";
      at: number;
      skillName: string;
      displayName?: string;
      reason: string;
      source: "model" | "user-slash";
    }
  | {
      type: "fork_progress";
      at: number;
      agentId: string;
      iteration: number;
      phase: "plan" | "tool_execution" | "respond";
      summary: string;
    }
  | {
      type: "assistant_response";
      at: number;
      iteration: number;
      content: string;
    }
  | {
      type: "agent_memory_updated";
      at: number;
      projectId: string;
      tenantId?: string;
      action: "remember" | "forget";
      slug?: string;
      reason?: string;
    };

function isTelemetryEvent(
  event: RemoteRunEvent,
): event is SpotlightExecutionEvent {
  return (
    event.type !== "host_action_request" &&
    event.type !== "run_completed" &&
    event.type !== "run_error" &&
    event.type !== "run_status" &&
    event.type !== "ping" &&
    event.type !== "memory_decision"
  );
}

function ensureStep(api: HandlerApi, id: string, label: string): AgentStep {
  const existing = api.getSteps().find((step) => step.id === id);
  if (existing) return existing;
  const next: AgentStep = { id, label, status: "pending" };
  api.setSteps([...api.getSteps(), next]);
  return next;
}

function paintYield(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

function formatEvidenceOutput(output: unknown): string {
  if (!Array.isArray(output)) return "";
  const blocks = output.flatMap((item, index) => {
    if (!item || typeof item !== "object") return [];
    const record = item as Record<string, unknown>;
    const content =
      typeof record.content === "string" ? record.content.trim() : "";
    if (!content) return [];
    const title =
      (typeof record.title === "string" && record.title.trim()) ||
      (typeof record.url === "string" && record.url.trim()) ||
      `资料 ${index + 1}`;
    const url = typeof record.url === "string" ? record.url.trim() : "";
    return [[title, url && url !== title ? url : "", content].filter(Boolean).join("\n")];
  });
  return blocks.join("\n\n");
}

function formatHostToolResultText(
  result: Extract<RemoteRunEvent, { type: "tool_result" }>["result"],
): string {
  const evidenceText = formatEvidenceOutput(result.output);
  if (evidenceText) return evidenceText;
  const summary = result.summary?.trim();
  if (
    summary &&
    summary.length > 48 &&
    !summary.startsWith("{") &&
    !summary.startsWith("[")
  ) {
    return summary;
  }
  if (result.output != null && typeof result.output === "object") {
    try {
      const payload = JSON.stringify(result.output, null, 2);
      if (payload && payload !== "{}") return payload;
    } catch {
      // fall through
    }
  }
  return summary || "";
}

function buildToolResultCall(
  event: Extract<RemoteRunEvent, { type: "tool_result" }>,
): AgentStepToolCall {
  const resultText = formatHostToolResultText(event.result);
  return {
    id: event.result.call.id,
    name: event.result.call.name,
    displayName: event.result.call.displayName,
    argsText: JSON.stringify(event.result.call.input ?? {}, null, 2),
    resultText,
    summary: event.result.summary,
    errorCode: event.result.errorCode,
    trace: event.result.trace,
    status: event.result.success ? "done" : "error",
  };
}

function toolCallFromRemote(
  event: Extract<RemoteRunEvent, { type: "tool_start" }>,
): AgentStepToolCall {
  return {
    id: event.call.id,
    name: event.call.name,
    displayName: event.call.displayName,
    argsText: JSON.stringify(event.call.input ?? {}, null, 2),
    status: "running",
  };
}

function toolCallFromHostAction(
  call: Extract<
    RemoteRunEvent,
    { type: "host_action_request" }
  >["request"]["call"],
  result: Awaited<ReturnType<typeof executeRemoteHostTool>>,
): AgentStepToolCall {
  const resultText = result.success
    ? "前端操作已执行。"
    : result.error || "前端操作执行失败。";
  return {
    id: call.id,
    name: call.name,
    displayName: call.displayName,
    argsText: JSON.stringify(call.input ?? {}, null, 2),
    resultText,
    summary: resultText,
    errorCode: result.errorCode,
    trace: result.trace,
    status: result.success ? "done" : "error",
  };
}

export type ToolLaneLookup = {
  sideEffectByName?: ReadonlyMap<string, ToolSideEffectV1>;
};

function laneForTool(name: string, lookup?: ToolLaneLookup): "gather" | "act" {
  return resolveToolLane(name, lookup?.sideEffectByName?.get(name));
}

function completeStepIfPresent(
  api: HandlerApi,
  id: string,
  fallbackContent?: string,
) {
  const step = api.getSteps().find((item) => item.id === id);
  if (!step || step.status === "done" || step.status === "error") return;
  api.setStep(id, "done", step.content ?? fallbackContent);
}

function activateLaneStep(api: HandlerApi, lane: "gather" | "act") {
  completeStepIfPresent(api, SPOTLIGHT_PIPELINE_STEP_IDS.understand);
  const stepId = toolLaneStepId(lane);
  const label = toolLaneStepLabel(lane);
  ensureStep(api, stepId, label);
  const step = api.getSteps().find((item) => item.id === stepId);
  if (!step || step.status === "active" || step.status === "done") return;
  api.setStep(stepId, "active", step.content);
}

function ensureLaneForTool(
  api: HandlerApi,
  name: string,
  lookup?: ToolLaneLookup,
): string {
  const lane = laneForTool(name, lookup);
  activateLaneStep(api, lane);
  return toolLaneStepId(lane);
}

export function beginHostToolCall(
  api: HandlerApi,
  call: Extract<
    RemoteRunEvent,
    { type: "host_action_request" }
  >["request"]["call"],
  lookup?: ToolLaneLookup,
) {
  const stepId = ensureLaneForTool(api, call.name, lookup);
  api.appendToolCallsToStep(stepId, [
    {
      id: call.id,
      name: call.name,
      displayName: call.displayName,
      argsText: JSON.stringify(call.input ?? {}, null, 2),
      status: "running",
    },
  ]);
}

export function settleHostToolCall(
  api: HandlerApi,
  call: Extract<
    RemoteRunEvent,
    { type: "host_action_request" }
  >["request"]["call"],
  result: Awaited<ReturnType<typeof executeRemoteHostTool>>,
  lookup?: ToolLaneLookup,
) {
  const stepId = ensureLaneForTool(api, call.name, lookup);
  api.appendToolCallsToStep(stepId, [toolCallFromHostAction(call, result)]);
}

function toolStepLabel(
  stepId: string,
  label: string | null | undefined,
): string {
  if (label) return label;
  if (stepId === SPOTLIGHT_PIPELINE_STEP_IDS.gather) return "获取信息";
  if (stepId === SPOTLIGHT_PIPELINE_STEP_IDS.act) return "操作页面";
  if (stepId === SPOTLIGHT_PIPELINE_STEP_IDS.answer) return "回答";
  if (stepId === SPOTLIGHT_PIPELINE_STEP_IDS.understand) return "理解问题";
  if (stepId === SPOTLIGHT_PIPELINE_STEP_IDS.tool) return "获取信息";
  return stepId;
}

export function responseStepLabel(_api?: HandlerApi): string {
  return "回答";
}

function setTransitionStep(
  api: HandlerApi,
  id: string,
  label: string,
  status: AgentStep["status"],
  content: string,
) {
  ensureStep(api, id, label);
  api.setStep(id, status, content);
}

export function applyLangGraphTransition(
  api: HandlerApi,
  event: Extract<SpotlightExecutionEvent, { type: "turn_transition" }>,
) {
  const summary = event.summary?.trim();
  switch (event.phase) {
    case "routing":
    case "analyzing":
      setTransitionStep(
        api,
        SPOTLIGHT_PIPELINE_STEP_IDS.understand,
        "理解问题",
        "active",
        summary ?? "正在分析用户意图。",
      );
      return;
    case "router_done":
      setTransitionStep(
        api,
        SPOTLIGHT_PIPELINE_STEP_IDS.understand,
        "理解问题",
        "done",
        summary ?? "意图分析已完成。",
      );
      return;
    case "knowledge_agent_start":
      completeStepIfPresent(api, SPOTLIGHT_PIPELINE_STEP_IDS.understand);
      setTransitionStep(
        api,
        SPOTLIGHT_PIPELINE_STEP_IDS.gather,
        "获取信息",
        "active",
        summary ?? "正在检索资料。",
      );
      return;
    case "knowledge_agent_done":
      completeStepIfPresent(
        api,
        SPOTLIGHT_PIPELINE_STEP_IDS.gather,
        summary ?? "资料已就绪。",
      );
      return;
    case "action_agent_start":
      completeStepIfPresent(api, SPOTLIGHT_PIPELINE_STEP_IDS.understand);
      return;
    case "action_agent_done":
      completeStepIfPresent(api, SPOTLIGHT_PIPELINE_STEP_IDS.gather);
      completeStepIfPresent(
        api,
        SPOTLIGHT_PIPELINE_STEP_IDS.act,
        summary ?? "页面操作已完成。",
      );
      return;
    case "voice_briefing_start":
    case "voice_speak_start":
      completeStepIfPresent(api, SPOTLIGHT_PIPELINE_STEP_IDS.answer);
      return;
    case "voice_briefing_done":
    case "voice_speak_done":
      return;
    case "memory_recall":
      setTransitionStep(
        api,
        SPOTLIGHT_PIPELINE_STEP_IDS.understand,
        "理解问题",
        "done",
        summary ?? "已结合用户明确保存的长期记忆。",
      );
      return;
    default:
      return;
  }
}

export async function applyRemoteEvent(
  api: HandlerApi,
  event: RemoteRunEvent,
  lookup?: ToolLaneLookup,
) {
  if (event.type === "ping") return;

  if (event.type === "step_sync") {
    api.setSteps(
      event.steps.map((step) => ({
        id: step.id,
        label: step.label,
        status: step.status,
        content: api.getSteps().find((item) => item.id === step.id)?.content,
      })),
    );
  } else if (event.type === "step_status") {
    ensureStep(api, event.stepId, event.label ?? event.stepId);
    api.setStep(event.stepId, event.status, event.content);
  } else if (event.type === "step_content") {
    let stepId = event.stepId;
    let content = event.content;

    // 兼容旧服务端：loop 规划摘要误写入 intent 步骤时，重定向到获取信息。
    if (
      (stepId === SPOTLIGHT_PIPELINE_STEP_IDS.intent ||
        stepId === SPOTLIGHT_PIPELINE_STEP_IDS.understand) &&
      isLoopPlanningChunk(content)
    ) {
      stepId = SPOTLIGHT_PIPELINE_STEP_IDS.gather;
    } else if (
      (stepId === SPOTLIGHT_PIPELINE_STEP_IDS.intent ||
        stepId === SPOTLIGHT_PIPELINE_STEP_IDS.understand) &&
      event.mode === "replace"
    ) {
      const { intent, misplacedPlanning } = splitIntentStepContent(content);
      content = intent;
      if (misplacedPlanning.trim()) {
        ensureStep(api, SPOTLIGHT_PIPELINE_STEP_IDS.gather, "获取信息");
        api.appendChunkToStep(
          SPOTLIGHT_PIPELINE_STEP_IDS.gather,
          misplacedPlanning,
        );
      }
    }

    ensureStep(api, stepId, toolStepLabel(stepId, event.label));
    if (event.mode === "replace") {
      api.setStep(
        stepId,
        api.getSteps().find((step) => step.id === stepId)?.status ?? "active",
        content,
      );
    } else {
      if (
        stepId === SPOTLIGHT_PIPELINE_STEP_IDS.tool ||
        stepId === SPOTLIGHT_PIPELINE_STEP_IDS.gather ||
        stepId === SPOTLIGHT_PIPELINE_STEP_IDS.act
      ) {
        const lane =
          stepId === SPOTLIGHT_PIPELINE_STEP_IDS.act ? "act" : "gather";
        activateLaneStep(api, lane);
      }
      api.appendChunkToStep(stepId, content);
      await paintYield();
    }
  } else if (event.type === "step_artifact") {
    const artifactStepId =
      event.stepId === SPOTLIGHT_PIPELINE_STEP_IDS.tool
        ? SPOTLIGHT_PIPELINE_STEP_IDS.gather
        : event.stepId;
    ensureStep(api, artifactStepId, toolStepLabel(artifactStepId, event.label));
    if (
      artifactStepId === SPOTLIGHT_PIPELINE_STEP_IDS.gather ||
      artifactStepId === SPOTLIGHT_PIPELINE_STEP_IDS.act
    ) {
      activateLaneStep(
        api,
        artifactStepId === SPOTLIGHT_PIPELINE_STEP_IDS.act ? "act" : "gather",
      );
    }
    if (event.artifact === "tool_calls" && event.toolCalls?.length) {
      api.appendToolCallsToStep(artifactStepId, event.toolCalls);
    } else if (event.artifact === "attachments" && event.attachments?.length) {
      api.appendAttachmentsToStep(artifactStepId, event.attachments);
    } else if (event.artifact === "files" && event.files?.length) {
      api.appendFilesToStep(artifactStepId, event.files);
    } else if (event.artifact === "artifacts" && event.artifacts?.length) {
      api.appendArtifactsToStep(artifactStepId, event.artifacts);
    } else if (event.artifact === "chat_items" && event.chatItems?.length) {
      api.appendChatItemsToStep(artifactStepId, event.chatItems);
    }
  } else if (event.type === "tool_start") {
    const stepId = ensureLaneForTool(api, event.call.name, lookup);
    api.appendToolCallsToStep(stepId, [toolCallFromRemote(event)]);
  } else if (event.type === "tool_progress") {
    const stepId = ensureLaneForTool(api, event.call.name, lookup);
    api.appendToolCallsToStep(stepId, [
      {
        id: event.call.id,
        name: event.call.name,
        displayName: event.call.displayName,
        argsText: JSON.stringify(event.call.input ?? {}, null, 2),
        summary: event.summary,
        status: "running",
      },
    ]);
  } else if (event.type === "tool_result") {
    const stepId = ensureLaneForTool(api, event.result.call.name, lookup);
    api.appendToolCallsToStep(stepId, [buildToolResultCall(event)]);
    if (event.result.attachments?.length) {
      api.appendAttachmentsToStep(stepId, event.result.attachments);
    }
    if (event.result.files?.length) {
      api.appendFilesToStep(stepId, event.result.files);
    }
    if (event.result.toolCalls?.length) {
      api.appendToolCallsToStep(stepId, event.result.toolCalls);
    }
  } else if (event.type === "skill_permission_request") {
    const { useSpotlightStore } = await import("../store/spotlightStore.js");
    useSpotlightStore().setPendingSkillPermission({
      skillName: event.skillName,
      displayName: event.displayName,
      reason: event.reason,
      source: event.source,
      at: event.at,
    });
  } else if (event.type === "fork_progress") {
    const stepId = SPOTLIGHT_PIPELINE_STEP_IDS.gather;
    ensureStep(api, stepId, "获取信息");
    api.appendChunkToStep(
      stepId,
      `\n[fork ${event.agentId}] 第 ${event.iteration} 轮 · ${event.phase}：${event.summary}\n`,
    );
  } else if (event.type === "turn_transition") {
    applyLangGraphTransition(api, event);
  } else if (event.type === "memory_decision") {
    const labels: Record<SpotlightMemoryDecision["action"], string> = {
      reuse: "已复用项目记忆",
      augment: "正在结合历史项目结论",
      refresh: "资料可能变化，正在重新验证",
      ignore: "未发现可直接使用的项目记忆",
    };
    const existing = api
      .getSteps()
      .find((item) => item.id === SPOTLIGHT_PIPELINE_STEP_IDS.understand);
    const nextStatus =
      event.decision.action === "reuse" || existing?.status === "done"
        ? "done"
        : "active";
    setTransitionStep(
      api,
      SPOTLIGHT_PIPELINE_STEP_IDS.understand,
      "理解问题",
      nextStatus,
      labels[event.decision.action],
    );
  } else if (event.type === "run_status") {
    const detail = event.detail?.trim();
    if (detail) {
      const lane =
        api.getSteps().find((step) => step.id === SPOTLIGHT_PIPELINE_STEP_IDS.act)
          ? SPOTLIGHT_PIPELINE_STEP_IDS.act
          : SPOTLIGHT_PIPELINE_STEP_IDS.gather;
      ensureStep(api, lane, toolStepLabel(lane, null));
      api.appendChunkToStep(lane, `\n${detail}\n`);
    }
  } else if (event.type === "assistant_response") {
    completeStepIfPresent(api, SPOTLIGHT_PIPELINE_STEP_IDS.understand);
    completeStepIfPresent(api, SPOTLIGHT_PIPELINE_STEP_IDS.gather);
    completeStepIfPresent(api, SPOTLIGHT_PIPELINE_STEP_IDS.act);
    ensureStep(api, SPOTLIGHT_PIPELINE_STEP_IDS.answer, "回答");
    api.setStep(
      SPOTLIGHT_PIPELINE_STEP_IDS.answer,
      "done",
      event.content.trim(),
    );
  }

  if (isTelemetryEvent(event)) {
    api.appendExecutionEvent?.(event);
  }
}

function canonicalToolCall(
  item: SpotlightToolCallItem | SpotlightKnowledgeSearchItem,
): AgentStepToolCall {
  const status = item.status === "completed"
    ? "done"
    : item.status === "failed"
      ? "error"
      : "running";
  if (item.type === "knowledge_search") {
    return {
      id: item.id,
      name: item.tool,
      displayName: item.displayName,
      argsText: JSON.stringify({ query: item.query }, null, 2),
      resultText: formatEvidenceOutput(item.result),
      summary: item.summary,
      status,
    };
  }
  return {
    id: item.id,
    name: item.tool,
    displayName: item.displayName,
    argsText: JSON.stringify(item.arguments ?? {}, null, 2),
    resultText: item.result === undefined
      ? undefined
      : typeof item.result === "string"
        ? item.result
        : JSON.stringify(item.result, null, 2),
    summary: item.summary ?? item.error?.message,
    errorCode: item.error?.code,
    trace: item.trace as AgentStepToolCall["trace"],
    status,
  };
}

/** Render only stable Thread / Turn / Item events; LangGraph phases stay server-side. */
export async function applyLifecycleEvent(
  api: HandlerApi,
  event: SpotlightTurnEvent,
  lookup?: ToolLaneLookup,
): Promise<void> {
  if (event.type === "ping") return;
  if (event.type === "turn.started") {
    setTransitionStep(
      api,
      SPOTLIGHT_PIPELINE_STEP_IDS.understand,
      "理解问题",
      "active",
      "正在理解您的问题。",
    );
    return;
  }
  if (event.type === "item.delta") {
    completeStepIfPresent(api, SPOTLIGHT_PIPELINE_STEP_IDS.understand);
    completeStepIfPresent(api, SPOTLIGHT_PIPELINE_STEP_IDS.gather);
    completeStepIfPresent(api, SPOTLIGHT_PIPELINE_STEP_IDS.act);
    const step = ensureStep(api, SPOTLIGHT_PIPELINE_STEP_IDS.answer, "回答");
    if (step.status !== "active") {
      api.setStep(SPOTLIGHT_PIPELINE_STEP_IDS.answer, "active", step.content ?? "");
    }
    if (typeof api.appendChunkToStep === "function") {
      api.appendChunkToStep(SPOTLIGHT_PIPELINE_STEP_IDS.answer, event.delta);
    } else {
      const current =
        api.getSteps().find((s) => s.id === SPOTLIGHT_PIPELINE_STEP_IDS.answer)
          ?.content ?? "";
      api.setStep(
        SPOTLIGHT_PIPELINE_STEP_IDS.answer,
        "active",
        `${current}${event.delta}`,
      );
    }
    return;
  }
  if (event.type === "item.started" || event.type === "item.updated" || event.type === "item.completed") {
    const item = event.item;
    if (item.type === "reasoning") {
      if (item.category === "voice") {
        return;
      }
      if (item.category === "routing" || item.category === "memory") {
        setTransitionStep(
          api,
          SPOTLIGHT_PIPELINE_STEP_IDS.understand,
          "理解问题",
          event.type === "item.completed" ? "done" : "active",
          item.summary,
        );
      } else {
        const actionProgress = /页面|操作|执行/u.test(item.summary);
        const stepId = actionProgress
          ? SPOTLIGHT_PIPELINE_STEP_IDS.act
          : SPOTLIGHT_PIPELINE_STEP_IDS.gather;
        ensureStep(api, stepId, actionProgress ? "操作页面" : "获取信息");
        api.setStep(
          stepId,
          event.type === "item.completed" ? "done" : "active",
          item.summary,
        );
      }
      return;
    }
    if (item.type === "skill_use") {
      const stepId = "skills";
      const previous = ensureStep(api, stepId, "使用 Skill");
      const line = `- ${item.displayName}${item.skill === item.displayName ? "" : `（${item.skill}）`}`;
      const content = previous.content?.includes(line)
        ? previous.content
        : [previous.content, line].filter(Boolean).join("\n");
      api.setStep(stepId, item.status === "failed" ? "error" : "done", content);
      useAgentSessionStore().setInvokedSkills([
        ...useAgentSessionStore().invokedSkills.filter(
          (skill) => skill.skillName !== item.skill,
        ),
        { skillName: item.skill, invokedAt: event.at },
      ]);
      return;
    }
    if (item.type === "tool_call" || item.type === "knowledge_search") {
      const name = item.type === "tool_call" ? item.tool : item.tool;
      const stepId = ensureLaneForTool(api, name, lookup);
      api.appendToolCallsToStep(stepId, [canonicalToolCall(item)]);
      if (item.status === "completed" || item.status === "failed") {
        completeStepIfPresent(api, stepId);
      }
      return;
    }
    if (item.type === "memory") {
      setTransitionStep(
        api,
        SPOTLIGHT_PIPELINE_STEP_IDS.understand,
        "理解问题",
        item.action === "reuse" ? "done" : "active",
        item.summary,
      );
      return;
    }
    if (item.type === "agent_message") {
      completeStepIfPresent(api, SPOTLIGHT_PIPELINE_STEP_IDS.understand);
      completeStepIfPresent(api, SPOTLIGHT_PIPELINE_STEP_IDS.gather);
      completeStepIfPresent(api, SPOTLIGHT_PIPELINE_STEP_IDS.act);
      ensureStep(api, SPOTLIGHT_PIPELINE_STEP_IDS.answer, "回答");
      const nextStatus =
        event.type === "item.completed" || item.status === "completed"
          ? "done"
          : "active";
      const existing =
        api.getSteps().find((s) => s.id === SPOTLIGHT_PIPELINE_STEP_IDS.answer)
          ?.content ?? "";
      const nextText = item.text.trim() || existing;
      api.setStep(SPOTLIGHT_PIPELINE_STEP_IDS.answer, nextStatus, nextText);
      return;
    }
    if (item.type === "user_question") {
      const { useSpotlightStore } = await import("../store/spotlightStore.js");
      const store = useSpotlightStore();
      const stepId = "user_question";
      ensureStep(api, stepId, "等待选择");
      if (item.status === "waiting_for_client") {
        const headline = item.questions[0]?.question ?? "请选择一项继续";
        api.setStep(stepId, "active", headline);
        store.setPendingUserQuestion({
          turnId: event.turnId,
          requestId: item.requestId,
          questions: item.questions,
        });
      } else if (item.status === "completed") {
        const picked = (item.answers ?? [])
          .map((a) =>
            [...(a.selected ?? []), ...(a.customText ? [a.customText] : [])]
              .filter(Boolean)
              .join("、"),
          )
          .filter(Boolean)
          .join("；");
        api.setStep(stepId, "done", picked ? `已选择：${picked}` : "已确认");
        store.clearPendingUserQuestion(item.requestId);
      }
      return;
    }
    if (item.type === "action_card") {
      const { useSpotlightStore } = await import("../store/spotlightStore.js");
      useSpotlightStore().appendActionCard({
        id: item.id,
        title: item.title,
        description: item.description,
        actions: item.actions,
      });
      return;
    }
    if (item.type === "voice_sentence") {
      return;
    }
    if (item.type === "error") {
      api.setError(item.message);
    }
    return;
  }
  if (event.type === "turn.failed") {
    api.setError(event.error.message);
  }
}

export async function warmupSpotlightRemoteContext(
  signal?: AbortSignal,
): Promise<void> {
  await Promise.allSettled([
    getSpotlightAppClient().initialize(signal),
    ensureSpotlightMeta(signal),
  ]);
}

const MAX_FALLBACK_CONVERSATION_HISTORY = 12;

async function buildRemotePayload(
  userQuestion: string,
  signal?: AbortSignal,
  options?: SpotlightPipelineRunOptions,
) {
  const session = useAgentSessionStore();
  const runtime = useSpotlightRuntimeStore();
  const memoryPreference = useSpotlightMemoryPreferenceStore();
  const modelPreference = useSpotlightModelStore();
  await modelPreference.loadModels();
  if (!modelPreference.selectedModel) {
    throw new Error(
      modelPreference.error
        ? `无法加载可用模型列表：${modelPreference.error}`
        : "当前没有可用模型，请先刷新模型列表。",
    );
  }
  const scope = resolveCurrentSpotlightScope(options?.scope);
  const hostManifest = await ensureHostToolsManifest(signal, scope);
  const config = getSpotlightConfig(scope);
  const uiContext = composeEffectiveUiContext(config.getUiContext, scope);
  const activeTools = collectActiveToolDescriptors(
    resolveConfiguredStaticTools(config),
    (uiContext ?? {}) as Record<string, unknown>,
    scope,
  );
  const recentHistory = Array.isArray(session.conversationHistory)
    ? session.conversationHistory.slice(-MAX_FALLBACK_CONVERSATION_HISTORY)
    : [];
  return {
    hostManifest,
    payload: {
      projectId: getSpotlightProjectId(),
      input: userQuestion,
      interactionMode: options?.interactionMode ?? "text",
      memorySubjectId: config.getMemorySubjectId?.() ?? undefined,
      memoryRefreshRequested: options?.forceMemoryRefresh === true,
      model: modelPreference.selectedModel || undefined,
      uiContext,
      activeTools,
      sessionState: {
        sessionId: session.sessionId,
        activeTaskId: session.activeTaskId,
        activeTopic: session.activeTopic,
        pendingTask: session.pendingTask,
        conversationSummary: session.conversationSummary,
        summarizedTurnCount: session.summarizedTurnCount,
        conversationHistory: recentHistory,
        lastAssistantReply: session.getLastAssistantContent(),
        invokedSkills: session.invokedSkills,
        skillPermissionGrants: session.skillPermissionGrants,
        memoryEnabled: memoryPreference.enabled,
        memoryReadEnabled: memoryPreference.enabled,
        memoryWriteEnabled: true,
      },
      runtimeState: {
        activeDomain: runtime.activeDomain,
        activeTarget: runtime.activeTarget,
        activeAction: runtime.activeAction,
        resumableAction: runtime.resumableAction,
        lastResolvedTarget: runtime.lastResolvedTarget,
      },
    },
  };
}

function computeToolDescriptorsSignature(
  tools: readonly { name: string; description?: string; inputSchema?: unknown }[],
): string {
  return tools
    .map(
      (t) =>
        `${t.name}:${t.description ?? ""}:${JSON.stringify(t.inputSchema ?? null)}`,
    )
    .join("|");
}

export async function runRemoteSpotlightPipeline(
  userQuestion: string,
  api: HandlerApi,
  options?: SpotlightPipelineRunOptions,
): Promise<SpotlightPipelineRunOutcome> {
  const scope = resolveCurrentSpotlightScope(options?.scope);
  return withSpotlightScope(scope, async () => {
    const signal = api.getSignal();
    const { payload, hostManifest } = await buildRemotePayload(
      userQuestion,
      signal,
      { ...options, scope },
    );
    const allowedHostNames = new Set(hostManifest.tools.map((t) => t.name));
    let lastSentToolsSignature = computeToolDescriptorsSignature(
      payload.activeTools ?? [],
    );
    const sideEffectMap = new Map(
      hostManifest.tools.map((tool) => [tool.name, tool.sideEffect]),
    );
    const lookup: ToolLaneLookup = {
      sideEffectByName: sideEffectMap,
    };
    const client = getSpotlightAppClient(scope);
    const session = useAgentSessionStore();
    const thread = await client.startThread(session.sessionId, signal);
    const useDeltaProtocol = client.supportsActiveToolRefs;
    let activeToolRevision = 0;
    let activeNameSet = new Set((payload.activeTools ?? []).map((t) => t.name));

    const startPayload = useDeltaProtocol
      ? (() => {
          const { activeTools: _omitFull, ...rest } = payload;
          return {
            ...rest,
            scopeId: scope.id,
            activeToolNames: [...activeNameSet].sort(),
            activeToolRevision: 0,
          };
        })()
      : payload;

    const turn = await client.startTurn(thread.id, startPayload, signal);
  if (signal) {
    activeRunBySignal.set(signal, turn.id);
    signal.addEventListener(
      "abort",
      () => {
        void client.cancelTurn(turn.id);
      },
      { once: true },
    );
  }

  let completedOutcome: SpotlightPipelineRunOutcome | null = null;

  const outcome = await executeSpotlightTurnStream({
    turnId: turn.id,
    stream: client.streamTurn(turn.id, signal),
    signal,
    onEvent: async (event) => {
      if (
        (event.type === "item.started" ||
          event.type === "item.updated" ||
          event.type === "item.completed") &&
        event.item.type === "voice_sentence"
      ) {
        options?.onVoiceSentence?.({
          index: event.item.index,
          text: event.item.text,
          generation: event.item.generation,
        });
      }
      await applyLifecycleEvent(api, event, lookup);
      if (event.type !== "item.delta") {
        await paintYield();
      }
      if (event.type === "turn.completed") {
        const metadata = event.metadata ?? {};
        const sessionPatch = metadata.sessionPatch as
          | Parameters<
              ReturnType<typeof useAgentSessionStore>["applySessionPatch"]
            >[0]
          | undefined;
        if (sessionPatch) session.applySessionPatch(sessionPatch);
        completedOutcome = {
          command: null,
          memoryReplay:
            (metadata.memoryReplay as SpotlightPipelineRunOutcome["memoryReplay"]) ??
            null,
          memoryDecision:
            (metadata.memoryDecision as SpotlightPipelineRunOutcome["memoryDecision"]) ??
            null,
          assistantReply: event.finalResponse,
        };
      }
    },
      approveTool: async ({ turnId, item, reason }) => {
        const config = getSpotlightConfig(scope);
      if (config.approveTool) {
        return Boolean(
          await config.approveTool({
            name: item.tool,
            displayName: item.displayName,
            input: item.arguments,
            reason,
          }),
        );
      }
      const { useSpotlightStore } = await import("../store/spotlightStore.js");
      return useSpotlightStore().requestToolApproval(
        {
          turnId,
          correlationId: item.clientRequest?.correlationId ?? item.id,
          name: item.tool,
          displayName: item.displayName,
          input: item.arguments,
          reason,
        },
        signal,
      );
    },
    onToolDenied: ({ item, reason }) => {
      settleHostToolCall(
        api,
        {
          id: item.id,
          name: item.tool,
          input: item.arguments,
          displayName: item.displayName,
        },
        {
          success: false,
          error: reason || "Tool execution was not approved",
          errorCode: "TOOL_APPROVAL_REQUIRED",
          trace: [],
          executionTarget: "host",
        },
        lookup,
      );
    },
    onApprovalError: ({ item, error }) => {
      settleHostToolCall(
        api,
        {
          id: item.id,
          name: item.tool,
          input: item.arguments,
          displayName: item.displayName,
        },
        {
          success: false,
          error: error.message,
          errorCode: "TOOL_APPROVAL_REQUIRED",
          trace: [],
          executionTarget: "host",
        },
        lookup,
      );
      api.setError(error.message);
    },
    executeTool: async ({ item, reportProgress, signal: runSig }) => {
      const call = {
        id: item.id,
        name: item.tool,
        input: item.arguments,
        displayName: item.displayName,
      };
      const onProgress = (summary: string) => {
        const clean = summary.trim();
        if (!clean) return;
        const stepId = ensureLaneForTool(api, call.name, lookup);
        api.appendToolCallsToStep(stepId, [
          {
            id: call.id,
            name: call.name,
            displayName: call.displayName,
            argsText: JSON.stringify(call.input ?? {}, null, 2),
            summary: clean,
            status: "running",
          },
        ]);
        reportProgress(clean);
      };
      const res = await executeRemoteHostTool(call, api, {
        allowedHostNames,
        onProgress,
        signal: runSig,
        scope,
      });
      settleHostToolCall(api, call, res, lookup);
      return {
        success: res.success,
        output: res.data,
        error: res.error,
        errorCode: res.errorCode,
        trace: res.trace,
      };
    },
    afterToolExecuted: async ({ item, signal: runSig }) => {
      await nextTick();
      const currentConfig = getSpotlightConfig(scope);
      const staticTools = resolveConfiguredStaticTools(currentConfig);
      const toolEffects = scope.toolEffects.get(item.tool);
      const waitForList = toolEffects?.waitFor ?? [];
      let readiness = {
        ready: true,
        status: "ready" as "ready" | "not_ready",
        timedOut: [] as string[],
        elapsedMs: 0,
      };
      if (waitForList.length > 0) {
        readiness = await scope.waitForConditions(waitForList, {
          timeoutMs:
            toolEffects?.timeoutMs ?? currentConfig.pageReadyTimeoutMs ?? 5_000,
          signal: runSig,
        });
      } else if (currentConfig.legacyGlobalReadyWait === true) {
        readiness = await scope.waitForReady({
          timeoutMs: currentConfig.pageReadyTimeoutMs ?? 5_000,
          signal: runSig,
        });
      } else if (
        currentConfig.legacyGlobalReadyWait === undefined &&
        scope.readyBarriers.size > 0 &&
        !scope.runtime.__warnedLegacyGlobalReadyWait
      ) {
        scope.runtime.__warnedLegacyGlobalReadyWait = true;
        console.warn(
          "[Spotlight 1.2] Registered ready barriers are not awaited globally after tools without `effects.waitFor`. Declare `effects: { waitFor: [...] }` on the tool or opt into `legacyGlobalReadyWait: true`.",
        );
      }
      const rawUiContext = composeEffectiveUiContext(
        currentConfig.getUiContext,
        scope,
      );
      const nextUiContext = !readiness.ready
        ? ({
            ...(rawUiContext ?? {}),
            _readiness: {
              status: "not_ready",
              ready: false,
              timedOut: readiness.timedOut,
            },
          } as typeof rawUiContext)
        : rawUiContext;
      const nextActiveTools = collectActiveToolDescriptors(
        staticTools,
        (nextUiContext ?? {}) as Record<string, unknown>,
        scope,
      );
      for (const tool of nextActiveTools) {
        allowedHostNames.add(tool.name);
        sideEffectMap.set(tool.name, tool.sideEffect);
      }
      if (useDeltaProtocol) {
        const nextNameSet = new Set(nextActiveTools.map((t) => t.name));
        const delta = computeActiveToolDelta({
          scopeId: scope.id,
          previousNames: activeNameSet,
          nextNames: nextNameSet,
          baseRevision: activeToolRevision,
        });
        if (delta) {
          activeToolRevision = delta.revision;
          activeNameSet = nextNameSet;
          return {
            uiContext: nextUiContext,
            scopeId: scope.id,
            activeToolDelta: delta,
          };
        }
        return {
          uiContext: nextUiContext,
          scopeId: scope.id,
        };
      }
      const nextSignature = computeToolDescriptorsSignature(nextActiveTools);
      const toolsChanged = nextSignature !== lastSentToolsSignature;
      if (toolsChanged) {
        lastSentToolsSignature = nextSignature;
      }
      return {
        uiContext: nextUiContext,
        ...(toolsChanged ? { activeTools: nextActiveTools } : {}),
      };
    },
    submitToolApproval: (id, approval, sig) =>
      client.submitToolApproval(id, approval, sig),
    submitToolProgress: (id, progress, sig) =>
      client.submitToolProgress(id, progress, sig),
    submitToolResult: (id, res, sig) => client.submitToolResult(id, res, sig),
  });

  if (outcome.failedError) {
    throw new Error(outcome.failedError.message);
  }
  return completedOutcome ?? { command: null };
  });
}

export async function cancelRemoteSpotlightRun(runId: string) {
  await getSpotlightAppClient().cancelTurn(runId);
}

export function cancelRemoteSpotlightRunForSignal(signal?: AbortSignal) {
  if (!signal) return;
  const runId = activeRunBySignal.get(signal);
  if (!runId) return;
  activeRunBySignal.delete(signal);
  void cancelRemoteSpotlightRun(runId);
}
