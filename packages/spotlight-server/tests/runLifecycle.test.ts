import { describe, expect, it } from "vitest";
import { brandString } from "@deepseek-ai/dsh-brand";
import {
  LlmAdapter,
  type GenerateOptions,
  type StreamChunk,
  type ToolCallId,
} from "@deepseek-ai/dsh-llm";
import type {
  FrontendToolDescriptorV1,
  HostToolResultRequest,
} from "@inupedia/spotlight-protocol";
import { RunManager, type SpotlightServerRunEvent } from "../src/runManager.js";
import { buildServer } from "../src/server.js";
import type { ProjectPack } from "../src/index.js";

class ScriptedAdapter extends LlmAdapter {
  private stepIdx = 0;

  constructor(
    private readonly steps: Array<
      | { kind: "tool"; name: string; args: Record<string, unknown> }
      | { kind: "text"; text: string }
    >,
  ) {
    super();
  }

  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    const step = this.steps[this.stepIdx++] ?? {
      kind: "text",
      text: "已完成操作。",
    };
    if (step.kind === "tool") {
      const id = brandString<ToolCallId>(`call_${this.stepIdx}`);
      const serialized = JSON.stringify(step.args);
      yield { type: "block-start", index: 0, blockType: "tool-call" };
      yield {
        type: "tool-call-delta",
        index: 0,
        id,
        name: step.name,
        argumentsDelta: serialized,
      };
      yield {
        type: "block-end",
        index: 0,
        block: {
          type: "tool-call",
          id,
          name: step.name,
          arguments: serialized,
        },
      };
      yield {
        type: "usage",
        usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      };
      yield { type: "finish", reason: { kind: "tool-calls" } };
      return;
    }

    yield { type: "block-start", index: 0, blockType: "text" };
    for (const part of [step.text.slice(0, 8), step.text.slice(8)]) {
      if (part) yield { type: "text-delta", index: 0, text: part };
    }
    yield {
      type: "block-end",
      index: 0,
      block: { type: "text", text: step.text },
    };
    yield {
      type: "usage",
      usage: { inputTokens: 60, outputTokens: 24, totalTokens: 84 },
    };
    yield { type: "finish", reason: { kind: "stop" } };
  }
}

const openVideo: FrontendToolDescriptorV1 = {
  name: "panel.playVideoMonitoringFullscreenByName",
  version: "1.0.0",
  description: "按名称打开视频监控",
  inputSchema: {
    type: "object",
    properties: { name: { type: "string" } },
    required: ["name"],
    additionalProperties: false,
  },
  sideEffect: "ui",
  replayPolicy: "safe",
  riskLevel: "low",
};

function pack(): ProjectPack {
  return { projectId: "test-project", serverTools: [] };
}

function knowledgeManager(
  reply = "引大济岷是四川重大跨流域引调水工程，设计多年平均引水量丰富。",
  extra: Partial<ConstructorParameters<typeof RunManager>[0]> = {},
): RunManager {
  return new RunManager({
    project: pack(),
    llmAdapter: new ScriptedAdapter([{ kind: "text", text: reply }]),
    hostActionTimeoutMs: 30_000,
    hostActionMaxWaitMs: 60_000,
    ...extra,
  });
}

function actionManager(): RunManager {
  return new RunManager({
    project: pack(),
    llmAdapter: new ScriptedAdapter([
      {
        kind: "tool",
        name: openVideo.name,
        args: { name: "1号洞口" },
      },
      {
        kind: "text",
        text: "已为您全屏打开1号洞口视频监控。",
      },
    ]),
    hostActionTimeoutMs: 30_000,
    hostActionMaxWaitMs: 60_000,
  });
}

function runRequest(question: string) {
  return {
    projectId: "test-project",
    sessionId: "session-a",
    userQuestion: question,
    uiContext: { route: "/tunnel", selectedTunnelId: 7 },
    skills: [
      {
        name: "skill.monitoring",
        description: "视频监控",
        allowedTools: [openVideo.name],
      },
    ],
    clientToolManifest: {
      protocolVersion: "spotlight.capabilities/1" as const,
      projectId: "test-project",
      frontendBuildId: "test",
      manifestDigest: "test-digest",
      tools: [openVideo],
    },
  };
}

function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - startedAt > timeoutMs) {
        return reject(new Error("timed out waiting for run state"));
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

describe("run lifecycle across connections (DSH runtime)", () => {
  it("numbers every event so a reader can resume from a cursor", async () => {
    const runs = knowledgeManager();
    try {
      const run = runs.createRun(runRequest("水库的库容是多少"));
      const seen: SpotlightServerRunEvent[] = [];
      runs.subscribe(run.id, (event) => seen.push(event));
      await waitFor(() => seen.some((event) => event.type === "run_completed"));

      expect(seen.length).toBeGreaterThan(1);
      expect(seen.map((event) => event.seq)).toEqual(
        seen.map((_, index) => index + 1),
      );
      expect(runs.cancelRun(run.id)).toBe(false);
    } finally {
      await runs.dispose();
    }
  });

  it("resumes a reconnecting reader from its cursor instead of replaying the turn", async () => {
    const runs = knowledgeManager();
    try {
      const run = runs.createRun(runRequest("水库的库容是多少"));
      const full: SpotlightServerRunEvent[] = [];
      runs.subscribe(run.id, (event) => full.push(event));
      await waitFor(() => full.some((event) => event.type === "run_completed"));

      const resumed: SpotlightServerRunEvent[] = [];
      runs.subscribe(run.id, (event) => resumed.push(event), 1);

      expect(full.length).toBeGreaterThan(1);
      expect(resumed).toHaveLength(full.length - 1);
      expect(resumed.every((event) => event.seq > 1)).toBe(true);
      expect(resumed.at(-1)?.type).toBe("run_completed");
    } finally {
      await runs.dispose();
    }
  });

  it("keeps a run alive when the browser disconnects mid host call and redispatches on reconnect", async () => {
    const runs = actionManager();
    try {
      const run = runs.createRun(runRequest("打开1号洞口的视频监控"));
      const first: SpotlightServerRunEvent[] = [];
      const unsubscribe = runs.subscribe(run.id, (event) => first.push(event));
      await waitFor(() =>
        first.some((event) => event.type === "host_action_request"),
      );
      const dispatched = first.find(
        (event) => event.type === "host_action_request",
      ) as Extract<SpotlightServerRunEvent, { type: "host_action_request" }>;

      unsubscribe?.();
      expect(runs.getRun(run.id)?.status).toBe("waiting_for_host");

      const resumed: SpotlightServerRunEvent[] = [];
      runs.subscribe(run.id, (event) => resumed.push(event), dispatched.seq);
      const redispatch = resumed.find(
        (event) => event.type === "host_action_request",
      ) as Extract<SpotlightServerRunEvent, { type: "host_action_request" }>;

      expect(redispatch).toBeDefined();
      expect(redispatch.request.correlationId).toBe(
        dispatched.request.correlationId,
      );
      expect(redispatch.request.dispatch).toBe(2);
      expect(runs.getRun(run.id)?.status).toBe("running");

      const result: HostToolResultRequest = {
        correlationId: dispatched.request.correlationId,
        success: true,
        output: { opened: "1号洞口" },
        uiContext: { route: "/tunnel", activeVideoChannel: "1号洞口" },
      };
      expect(runs.completeHostAction(run.id, result)).toBe(true);
      await waitFor(() =>
        resumed.some((event) => event.type === "run_completed"),
      );
    } finally {
      await runs.dispose();
    }
  });

  it("does not replay an outstanding host call twice to one reader", async () => {
    const runs = actionManager();
    try {
      const run = runs.createRun(runRequest("打开1号洞口的视频监控"));
      const seen: SpotlightServerRunEvent[] = [];
      const unsubscribe = runs.subscribe(run.id, (event) => seen.push(event));
      await waitFor(() =>
        seen.some((event) => event.type === "host_action_request"),
      );
      unsubscribe?.();

      const replayed: SpotlightServerRunEvent[] = [];
      runs.subscribe(run.id, (event) => replayed.push(event), 0);
      const requests = replayed.filter(
        (event) => event.type === "host_action_request",
      );

      expect(requests).toHaveLength(1);
    } finally {
      await runs.dispose();
    }
  });

  it("refreshes the observation from the host result", async () => {
    const runs = actionManager();
    try {
      const run = runs.createRun(runRequest("打开1号洞口的视频监控"));
      const seen: SpotlightServerRunEvent[] = [];
      runs.subscribe(run.id, (event) => seen.push(event));
      await waitFor(() =>
        seen.some((event) => event.type === "host_action_request"),
      );
      const dispatched = seen.find(
        (event) => event.type === "host_action_request",
      ) as Extract<SpotlightServerRunEvent, { type: "host_action_request" }>;

      expect(runs.getRun(run.id)?.observed).toMatchObject({
        selectedTunnelId: 7,
      });
      runs.completeHostAction(run.id, {
        correlationId: dispatched.request.correlationId,
        success: true,
        output: {},
        uiContext: { route: "/tunnel", activeVideoChannel: "1号洞口" },
      });
      expect(runs.getRun(run.id)?.observed).toEqual({
        route: "/tunnel",
        activeVideoChannel: "1号洞口",
      });
      await waitFor(() => seen.some((event) => event.type === "run_completed"));
    } finally {
      await runs.dispose();
    }
  });
});

describe("Thread / Turn / Item lifecycle API (DSH runtime)", () => {
  it("streams voice sentences before completing a voice turn", async () => {
    const runs = knowledgeManager(
      "引大济岷是四川省重大跨流域调水工程。它连接大渡河与成都平原，供水保障意义重大。",
    );
    const origin = "https://map.example";
    const app = await buildServer({
      runManager: runs,
      projectId: "test-project",
      corsOrigin: [origin],
    });
    try {
      const { userQuestion: _userQuestion, ...request } =
        runRequest("介绍一下引大济岷");
      const turnResponse = await app.inject({
        method: "POST",
        url: "/v1/threads/thread-voice/turns",
        payload: {
          ...request,
          input: "介绍一下引大济岷",
          interactionMode: "voice",
        },
      });
      expect(turnResponse.statusCode).toBe(200);
      const turnId = turnResponse.json().turn.id as string;
      await waitFor(() => runs.getRun(turnId)?.status === "completed");

      const stream = await app.inject({
        method: "GET",
        url: `/v1/turns/${turnId}/events`,
        headers: { origin },
      });
      expect(stream.headers["access-control-allow-origin"]).toBe(origin);
      const lifecycleEvents = stream.body
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map(
          (line) =>
            JSON.parse(line.slice(6)) as {
              type: string;
              item?: { type?: string };
            },
        );
      const itemTypes = lifecycleEvents
        .filter((event) => event.type === "item.completed")
        .map((event) => event.item?.type);

      expect(itemTypes).toContain("voice_sentence");
      expect(itemTypes).toContain("agent_message");
      expect(lifecycleEvents.at(-1)?.type).toBe("turn.completed");
    } finally {
      await app.close();
      await runs.dispose();
    }
  });

  it("runs a browser Tool, attributes linked Skill, and supports POST /v1/turns/:turnId/questions", async () => {
    const runs = new RunManager({
      project: pack(),
      llmAdapter: new ScriptedAdapter([
        {
          kind: "tool",
          name: "ask_user_question",
          args: {
            questions: [
              {
                id: "cam",
                question: "请选择要查看的洞口监控：",
                options: [{ label: "1号洞口" }, { label: "2号洞口" }],
              },
            ],
          },
        },
        {
          kind: "tool",
          name: openVideo.name,
          args: { name: "1号洞口" },
        },
        {
          kind: "text",
          text: "已为您打开1号洞口的视频监控。",
        },
      ]),
    });
    const app = await buildServer({
      runManager: runs,
      projectId: "test-project",
    });
    try {
      const threadResponse = await app.inject({
        method: "POST",
        url: "/v1/threads",
        payload: { projectId: "test-project", threadId: "thread-e2e" },
      });
      expect(threadResponse.statusCode).toBe(200);

      const { userQuestion: _userQuestion, ...request } =
        runRequest("打开洞口的视频监控");
      const turnResponse = await app.inject({
        method: "POST",
        url: "/v1/threads/thread-e2e/turns",
        payload: { ...request, input: "打开洞口的视频监控" },
      });
      expect(turnResponse.statusCode).toBe(200);
      const turnId = turnResponse.json().turn.id as string;

      let questionReq: Extract<
        SpotlightServerRunEvent,
        { type: "user_question_request" }
      > | undefined;
      let actionRequest: Extract<
        SpotlightServerRunEvent,
        { type: "host_action_request" }
      > | undefined;
      const events: SpotlightServerRunEvent[] = [];
      runs.subscribe(turnId, (event) => {
        events.push(event);
        if (event.type === "user_question_request") questionReq = event;
        if (event.type === "host_action_request") actionRequest = event;
      });

      await waitFor(() => questionReq !== undefined);
      const answerRes = await app.inject({
        method: "POST",
        url: `/v1/turns/${turnId}/questions`,
        payload: {
          requestId: questionReq!.requestId,
          answers: [{ id: "cam", selected: ["1号洞口"] }],
        },
      });
      expect(answerRes.statusCode).toBe(200);

      await waitFor(() => actionRequest !== undefined);
      const toolResult = await app.inject({
        method: "POST",
        url: `/v1/turns/${turnId}/tool-results`,
        payload: {
          correlationId: actionRequest!.request.correlationId,
          success: true,
          output: { opened: "1号洞口" },
          uiContext: { route: "/tunnel", activeVideoChannel: "1号洞口" },
        },
      });
      expect(toolResult.statusCode).toBe(200);
      await waitFor(() =>
        events.some((event) => event.type === "run_completed"),
      );

      const stream = await app.inject({
        method: "GET",
        url: `/v1/turns/${turnId}/events`,
      });
      expect(stream.statusCode).toBe(200);
      const lifecycleEvents = stream.body
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
      const items = lifecycleEvents
        .filter((event) => event.type === "item.completed")
        .map((event) => event.item as Record<string, unknown>);

      expect(lifecycleEvents[0]).toMatchObject({
        type: "turn.started",
        threadId: "thread-e2e",
        turnId,
      });
      expect(items).toContainEqual(
        expect.objectContaining({
          type: "user_question",
          status: "completed",
        }),
      );
      expect(items).toContainEqual(
        expect.objectContaining({
          type: "skill_use",
          skill: "skill.monitoring",
        }),
      );
      expect(items).toContainEqual(
        expect.objectContaining({
          type: "tool_call",
          tool: openVideo.name,
          status: "completed",
        }),
      );
      expect(lifecycleEvents.at(-1)).toMatchObject({
        type: "turn.completed",
        turn: { id: turnId, threadId: "thread-e2e", status: "completed" },
      });
    } finally {
      await app.close();
      await runs.dispose();
    }
  });
});

describe("capability tier gate & expiry", () => {
  it("rejects a manifest with unconfirmed external mutations", async () => {
    const runs = actionManager();
    const app = await buildServer({
      runManager: runs,
      projectId: "test-project",
    });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/runs",
        payload: {
          ...runRequest("提交采购单"),
          clientToolManifest: {
            protocolVersion: "spotlight.capabilities/1",
            projectId: "test-project",
            frontendBuildId: "test",
            manifestDigest: "test-digest",
            tools: [
              {
                ...openVideo,
                sideEffect: "external",
                replayPolicy: "never",
              },
            ],
          },
        },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe("TOOL_TIER_UNSUPPORTED");
    } finally {
      await app.close();
      await runs.dispose();
    }
  });

  it("answers 404 for a run that never existed and 410 for an expired run", async () => {
    const retired = knowledgeManager("完成。", { runTtlMs: 1 });
    const app = await buildServer({
      runManager: retired,
      projectId: "test-project",
    });
    try {
      const missing = await app.inject({
        method: "GET",
        url: `/v1/runs/${crypto.randomUUID()}/events`,
      });
      expect(missing.statusCode).toBe(404);

      const run = retired.createRun(runRequest("水库的库容是多少"));
      await waitFor(() => retired.isExpired(run.id));
      const gone = await app.inject({
        method: "GET",
        url: `/v1/runs/${run.id}/events`,
      });
      expect(gone.statusCode).toBe(410);
    } finally {
      await app.close();
      await retired.dispose();
    }
  });
});
