import type {
  SpotlightActionCardItem,
  SpotlightAgentMessageItem,
  SpotlightErrorItem,
  SpotlightItem,
  SpotlightKnowledgeSearchItem,
  SpotlightReasoningItem,
  SpotlightSkillUseItem,
  SpotlightToolCallItem,
  SpotlightTurn,
  SpotlightTurnEvent,
  SpotlightUserQuestionItem,
  SpotlightVoiceSentenceItem,
} from "@inupedia/spotlight-protocol";
import type { SpotlightServerRunEvent } from "./runManager.js";

type SpotlightTurnEventPayload<T = SpotlightTurnEvent> = T extends SpotlightTurnEvent
  ? Omit<T, "at" | "seq" | "threadId" | "turnId">
  : never;

function completedAt<T extends SpotlightItem>(item: T, at: number): T {
  return { ...item, status: "completed", completedAt: at };
}

function errorCode(error: string | undefined): string | undefined {
  const match = error?.match(/^([A-Z][A-Z0-9_]+):/u);
  return match?.[1];
}

function matchedSkills(summary: string | undefined): string[] {
  const value = summary?.match(/命中 Skill：([^；。]+)/u)?.[1];
  return value
    ? value
        .split(/[、,，]/u)
        .map((name) => name.trim())
        .filter(Boolean)
    : [];
}

function skillDisplayName(skill: string, names: Map<string, string>): string {
  return (
    names.get(skill) ??
    (skill === "skill.spoken-briefing" ? "口播转写" : skill)
  );
}

function isKnowledgeTool(name: string): boolean {
  return name === "web_search" || name === "project_knowledge_search";
}

/**
 * Projects server run events onto the stable Thread / Turn / Item SSE protocol.
 * One projector belongs to one turn so replay is deterministic.
 */
export class SpotlightLifecycleProjector {
  private sequence = 0;
  private readonly items = new Map<string, SpotlightItem>();
  private readonly skillNames: Map<string, string>;
  private readonly emittedSkills = new Set<string>();
  private streamedMessageStarted = false;
  private streamedMessageText = "";

  constructor(
    private readonly threadId: string,
    private readonly turnId: string,
    private readonly startedAt: number,
    skills: Array<{
      name: string;
      displayName?: string;
      interface?: { displayName?: string };
    }> = [],
  ) {
    this.skillNames = new Map(
      skills.map((skill) => [
        skill.name,
        skill.interface?.displayName ?? skill.displayName ?? skill.name,
      ]),
    );
  }

  startEvent(): SpotlightTurnEvent {
    const turn: SpotlightTurn = {
      id: this.turnId,
      threadId: this.threadId,
      status: "in_progress",
      startedAt: this.startedAt,
    };
    return this.envelope(this.startedAt, { type: "turn.started", turn });
  }

  private envelope(
    at: number,
    event: SpotlightTurnEventPayload,
  ): SpotlightTurnEvent {
    this.sequence += 1;
    return {
      ...event,
      at,
      seq: this.sequence,
      threadId: this.threadId,
      turnId: this.turnId,
    } as SpotlightTurnEvent;
  }

  private emitItem(
    at: number,
    kind: "item.started" | "item.updated" | "item.completed",
    item: SpotlightItem,
  ): SpotlightTurnEvent {
    this.items.set(item.id, item);
    return this.envelope(at, { type: kind, item });
  }

  private toolItem(
    event: Extract<SpotlightServerRunEvent, { type: "tool_start" }>,
  ) {
    const call = event.call;
    const target =
      call.target ??
      (call.name === "web_search" || call.name === "project_knowledge_search"
        ? ("server" as const)
        : ("browser" as const));
    return {
      id: call.id,
      type: "tool_call" as const,
      tool: call.name,
      displayName: call.displayName,
      target,
      arguments: call.input,
      status: "in_progress" as const,
      startedAt: event.at,
    } satisfies SpotlightToolCallItem;
  }

  project(event: SpotlightServerRunEvent): SpotlightTurnEvent[] {
    const at = event.at;
    if (event.type === "turn_transition") {
      const item = completedAt(
        {
          id: `reasoning:${event.seq}`,
          type: "reasoning",
          category:
            event.phase === "memory_recall"
              ? "memory"
              : event.phase.startsWith("voice_speak") ||
                  event.phase.startsWith("voice_briefing")
                ? "voice"
                : event.phase === "routing" ||
                    event.phase === "analyzing" ||
                    event.phase === "router_done"
                  ? "routing"
                  : "progress",
          summary: event.summary ?? "正在处理请求。",
          status: "in_progress",
          startedAt: at,
        } satisfies SpotlightReasoningItem,
        at,
      );
      const output = [this.emitItem(at, "item.completed", item)];
      const selectedSkills =
        event.matchedSkillNames ?? matchedSkills(event.summary);
      for (const skill of selectedSkills) {
        if (this.emittedSkills.has(skill)) continue;
        this.emittedSkills.add(skill);
        const skillItem = completedAt(
          {
            id: `skill:${skill}:${event.seq}`,
            type: "skill_use",
            skill,
            displayName: skillDisplayName(skill, this.skillNames),
            source: "router",
            summary: `已使用 Skill：${skill}`,
            status: "in_progress",
            startedAt: at,
          } satisfies SpotlightSkillUseItem,
          at,
        );
        output.push(this.emitItem(at, "item.completed", skillItem));
      }
      return output;
    }

    if (event.type === "skill_used") {
      if (this.emittedSkills.has(event.skill)) return [];
      this.emittedSkills.add(event.skill);
      const skillItem = completedAt(
        {
          id: `skill:${event.skill}:${event.seq}`,
          type: "skill_use",
          skill: event.skill,
          displayName:
            event.displayName ||
            skillDisplayName(event.skill, this.skillNames),
          source: event.source,
          summary: `已加载业务指南：${event.displayName || event.skill}`,
          status: "in_progress",
          startedAt: at,
        } satisfies SpotlightSkillUseItem,
        at,
      );
      return [this.emitItem(at, "item.completed", skillItem)];
    }

    if (event.type === "run_status") {
      if (!event.detail?.trim()) return [];
      const item = completedAt(
        {
          id: `progress:${event.seq}`,
          type: "reasoning",
          category: "progress",
          summary: event.detail.trim(),
          status: "in_progress",
          startedAt: at,
        } satisfies SpotlightReasoningItem,
        at,
      );
      return [this.emitItem(at, "item.completed", item)];
    }

    if (event.type === "tool_start") {
      if (isKnowledgeTool(event.call.name)) {
        const item = {
          id: event.call.id,
          type: "knowledge_search",
          tool: event.call.name,
          displayName: event.call.displayName,
          provider: event.call.name === "web_search" ? "web" : "knowledge",
          query:
            typeof event.call.input.query === "string"
              ? event.call.input.query
              : "",
          source: event.call.name === "web_search" ? "web" : "knowledge",
          status: "in_progress",
          startedAt: at,
        } satisfies SpotlightKnowledgeSearchItem;
        return [this.emitItem(at, "item.started", item)];
      }
      return [this.emitItem(at, "item.started", this.toolItem(event))];
    }

    if (event.type === "tool_progress") {
      const previous = this.items.get(event.call.id);
      if (previous?.type === "knowledge_search") {
        return [
          this.emitItem(at, "item.updated", {
            ...previous,
            summary: event.summary,
          }),
        ];
      }
      const item: SpotlightToolCallItem =
        previous?.type === "tool_call"
          ? { ...previous, summary: event.summary }
          : {
              id: event.call.id,
              type: "tool_call",
              tool: event.call.name,
              displayName: event.call.displayName,
              target: "server",
              arguments: event.call.input,
              summary: event.summary,
              status: "in_progress",
              startedAt: at,
            };
      return [
        this.emitItem(at, previous ? "item.updated" : "item.started", item),
      ];
    }

    if (event.type === "host_action_request") {
      const call = event.request.call;
      const previous = this.items.get(call.id);
      const item: SpotlightToolCallItem = {
        ...(previous?.type === "tool_call"
          ? previous
          : {
              id: call.id,
              type: "tool_call",
              tool: call.name,
              displayName: call.displayName,
              target: "browser",
              arguments: call.input,
              startedAt: at,
            }),
        status: "waiting_for_client",
        clientRequest: {
          correlationId: event.request.correlationId,
          dispatch: event.request.dispatch,
          inputDigest: event.request.inputDigest,
          approvalRequired: event.request.approvalRequired,
          approvalReason: event.request.approvalReason,
          approvalPending: event.request.approvalPending,
        },
      };
      return [
        this.emitItem(at, previous ? "item.updated" : "item.started", item),
      ];
    }

    if (event.type === "tool_result") {
      const previous = this.items.get(event.result.call.id);
      if (previous?.type === "knowledge_search") {
        const output = event.result.output;
        const resultCount = Array.isArray(output)
          ? output.length
          : output &&
              typeof output === "object" &&
              typeof (output as { count?: unknown }).count === "number"
            ? (output as { count: number }).count
            : undefined;
        const item: SpotlightKnowledgeSearchItem = {
          ...previous,
          status: event.result.success ? "completed" : "failed",
          completedAt: at,
          resultCount,
          summary: event.result.summary,
          result: event.result.output,
        };
        return [this.emitItem(at, "item.completed", item)];
      }
      const item: SpotlightToolCallItem = {
        ...(previous?.type === "tool_call"
          ? previous
          : {
              id: event.result.call.id,
              type: "tool_call",
              tool: event.result.call.name,
              displayName: event.result.call.displayName,
              target: "server",
              arguments: event.result.call.input,
              startedAt: at,
            }),
        status: event.result.success ? "completed" : "failed",
        completedAt: at,
        summary: event.result.summary,
        result: event.result.output,
        error: event.result.success
          ? undefined
          : {
              code: errorCode(event.result.error),
              message: event.result.error ?? event.result.summary,
              retryable: false,
            },
        trace: event.result.trace,
        clientRequest: undefined,
      };
      return [this.emitItem(at, "item.completed", item)];
    }

    if (event.type === "user_question_request") {
      const id = `question:${event.requestId}`;
      const item: SpotlightUserQuestionItem = {
        id,
        type: "user_question",
        requestId: event.requestId,
        questions: event.questions,
        status: "waiting_for_client",
        startedAt: at,
      };
      return [this.emitItem(at, "item.started", item)];
    }

    if (event.type === "user_question_answered") {
      const id = `question:${event.requestId}`;
      const previous = this.items.get(id);
      const item: SpotlightUserQuestionItem = completedAt(
        {
          id,
          type: "user_question",
          requestId: event.requestId,
          questions:
            previous?.type === "user_question" ? previous.questions : [],
          answers: event.answers,
          status: "in_progress",
          startedAt: previous?.startedAt ?? at,
        } satisfies SpotlightUserQuestionItem,
        at,
      );
      return [this.emitItem(at, "item.completed", item)];
    }

    if (event.type === "action_card") {
      const item: SpotlightActionCardItem = completedAt(
        {
          id: `action_card:${event.cardId}`,
          type: "action_card",
          title: event.title,
          description: event.description,
          actions: event.actions,
          status: "in_progress",
          startedAt: at,
        } satisfies SpotlightActionCardItem,
        at,
      );
      return [this.emitItem(at, "item.completed", item)];
    }

    if (event.type === "assistant_delta") {
      const itemId = `message:${this.turnId}`;
      const output: SpotlightTurnEvent[] = [];
      if (!this.streamedMessageStarted) {
        this.streamedMessageStarted = true;
        const startedItem: SpotlightAgentMessageItem = {
          id: itemId,
          type: "agent_message",
          text: "",
          status: "in_progress",
          startedAt: at,
        };
        output.push(this.emitItem(at, "item.started", startedItem));
      }
      this.streamedMessageText += event.delta;
      const existing = this.items.get(itemId);
      if (existing?.type === "agent_message") {
        this.items.set(itemId, { ...existing, text: this.streamedMessageText });
      }
      output.push(
        this.envelope(at, {
          type: "item.delta",
          itemId,
          itemType: "agent_message",
          delta: event.delta,
        }),
      );
      return output;
    }

    if (event.type === "assistant_response") {
      const itemId = `message:${this.turnId}`;
      const existing = this.items.get(itemId);
      const item = completedAt(
        {
          id: itemId,
          type: "agent_message",
          text: event.content,
          status: "in_progress",
          startedAt: existing?.startedAt ?? at,
        } satisfies SpotlightAgentMessageItem,
        at,
      );
      this.streamedMessageStarted = true;
      this.streamedMessageText = event.content;
      return [this.emitItem(at, "item.completed", item)];
    }

    if (event.type === "voice_sentence") {
      const item = completedAt(
        {
          id: `voice:${this.turnId}:${event.index}`,
          type: "voice_sentence",
          index: event.index,
          text: event.text,
          generation: event.generation,
          status: "in_progress",
          startedAt: at,
        } satisfies SpotlightVoiceSentenceItem,
        at,
      );
      return [this.emitItem(at, "item.completed", item)];
    }

    if (event.type === "run_completed") {
      const turn: SpotlightTurn = {
        id: this.turnId,
        threadId: this.threadId,
        status: "completed",
        startedAt: this.startedAt,
      };
      return [
        this.envelope(at, {
          type: "turn.completed",
          turn,
          finalResponse: event.assistantReply,
          summary: {
            items: this.items.size,
            toolCalls: event.summary.toolCalls,
            hostDispatches: event.summary.hostDispatches,
            hostRedispatches: event.summary.hostRedispatches,
            elapsedMs: event.summary.elapsedMs,
            inputTokens: event.summary.inputTokens,
            outputTokens: event.summary.outputTokens,
            totalTokens: event.summary.totalTokens,
            estimatedCostUsd: event.summary.estimatedCostUsd,
            contextCharacters: event.summary.contextCharacters,
            contextCompacted: event.summary.contextCompacted,
          },
          metadata: {
            commandName: event.commandName,
            stopReason: event.stopReason,
          },
        }),
      ];
    }

    const errorItem = completedAt(
      {
        id: `error:${this.turnId}`,
        type: "error",
        message: event.error,
        status: "failed",
        startedAt: at,
      } satisfies SpotlightErrorItem,
      at,
    );
    const itemEvent = this.emitItem(at, "item.completed", errorItem);
    const turn: SpotlightTurn = {
      id: this.turnId,
      threadId: this.threadId,
      status: "failed",
      startedAt: this.startedAt,
    };
    return [
      itemEvent,
      this.envelope(at, {
        type: "turn.failed",
        turn,
        error: { message: event.error },
      }),
    ];
  }
}
