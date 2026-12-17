import { InMemoryStore, MemorySaver } from "@langchain/langgraph";
import { AIMessage, AIMessageChunk } from "@langchain/core/messages";
import { FakeToolCallingModel } from "langchain";
import { describe, expect, it } from "vitest";
import type {
  FrontendToolDescriptorV1,
  SpotlightTurnEvent,
} from "@inupedia/spotlight-protocol";
import {
  buildServer,
  createClientLangChainTool,
  prepareRunSkills,
  RunManager,
  runSpotlightGraph,
  signScopedJwt,
  skillDeclaresKnowledgeThenAction,
  SpotlightDurableState,
  SpotlightPolicyEngine,
  type IntentDecision,
  type IntentRouter,
  type ProjectPack,
  type RunContext,
} from "../src/index.js";

function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - startedAt > timeoutMs) {
        return reject(new Error("timed out waiting for condition"));
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

const navTool: FrontendToolDescriptorV1 = {
  name: "openPanel",
  version: "1.0.0",
  description: "打开面板",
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

const mutateTool: FrontendToolDescriptorV1 = {
  name: "deleteRecord",
  version: "1.0.0",
  description: "删除记录",
  inputSchema: {
    type: "object",
    properties: { id: { type: "string" } },
    required: ["id"],
    additionalProperties: false,
  },
  tier: "mutate",
  sideEffect: "external",
  replayPolicy: "never",
  riskLevel: "high",
  requiresConfirmation: true,
};

describe("Architecture optimization regressions", () => {
  it("delivers re-dispatched host_action_request with strictly greater seq on /v1/turns reconnect (no deadlock)", async () => {
    const decision: IntentDecision = {
      route: "action",
      confidence: 1,
      reason: "test",
      requestedToolNames: [navTool.name],
      requestedToolInput: { name: "monitoring" },
      explicitActionEvidence: "打开",
      matchedSkillNames: ["skill.panels"],
    };
    const runs = new RunManager({
      project: { projectId: "demo", serverTools: [] },
      model: new FakeToolCallingModel({}),
      router: { async route() { return decision; } },
      checkpointer: new MemorySaver(),
      store: new InMemoryStore(),
    });
    const run = runs.createRun({
      projectId: "demo",
      sessionId: "t-reconnect",
      userQuestion: "打开监控面板",
      skills: [
        {
          name: "skill.panels",
          description: "面板",
          allowedTools: [navTool.name],
        },
      ],
      clientToolManifest: {
        protocolVersion: "spotlight.capabilities/1",
        projectId: "demo",
        frontendBuildId: "sha",
        manifestDigest: "digest",
        tools: [navTool],
      },
    });

    const firstConn: SpotlightTurnEvent[] = [];
    const unsub1 = runs.subscribeTurn(run.id, (e) => firstConn.push(e), 0);
    await waitFor(() =>
      firstConn.some(
        (e) =>
          (e.type === "item.started" || e.type === "item.updated") &&
          e.item.type === "tool_call" &&
          e.item.status === "waiting_for_client",
      ),
    );
    const firstDispatchEvent = firstConn.find(
      (e) =>
        (e.type === "item.started" || e.type === "item.updated") &&
        e.item.type === "tool_call" &&
        e.item.status === "waiting_for_client",
    )!;
    const lastSeqBeforeDrop = firstDispatchEvent.seq;
    // Simulate client disconnect mid host action.
    unsub1?.();
    expect(runs.getRun(run.id)?.status).toBe("waiting_for_host");

    // Reconnect from exact cursor lastSeqBeforeDrop — MUST receive dispatch: 2 with seq > lastSeqBeforeDrop!
    const secondConn: SpotlightTurnEvent[] = [];
    const unsub2 = runs.subscribeTurn(
      run.id,
      (e) => secondConn.push(e),
      lastSeqBeforeDrop,
    );
    const redispatch = secondConn.find(
      (e) =>
        (e.type === "item.started" || e.type === "item.updated") &&
        e.item.type === "tool_call" &&
        e.item.status === "waiting_for_client",
    );
    expect(redispatch).toBeDefined();
    expect(redispatch!.seq).toBeGreaterThan(lastSeqBeforeDrop);
    if (
      redispatch &&
      (redispatch.type === "item.started" || redispatch.type === "item.updated") &&
      redispatch.item.type === "tool_call"
    ) {
      expect(redispatch.item.clientRequest?.dispatch).toBe(2);
      expect(
        runs.reportHostProgress(
          run.id,
          redispatch.item.clientRequest!.correlationId,
          "正在切换场景…",
        ),
      ).toBe(true);
      expect(
        runs.completeHostAction(run.id, {
          correlationId: redispatch.item.clientRequest!.correlationId,
          success: true,
          output: { opened: "monitoring" },
        }),
      ).toBe(true);
    }
    await waitFor(() => secondConn.some((e) => e.type === "turn.completed"));
    expect(
      secondConn.some(
        (e) =>
          e.type === "item.updated" &&
          e.item.type === "tool_call" &&
          e.item.summary === "正在切换场景…",
      ),
    ).toBe(true);
    unsub2?.();
  });

  it("allows calling the same client tool multiple times with different inputs in one turn", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const invoked: string[] = [];
    const ctx: RunContext = {
      request: { projectId: "demo", userQuestion: "查两个面板" },
      runId: "r-1",
      project: { projectId: "demo", serverTools: [] },
      host: {
        async request(call) {
          calls.push(call.input);
          return {
            correlationId: call.id,
            success: true,
            output: { name: call.input.name },
          };
        },
      },
      signal: new AbortController().signal,
    };
    const lcTool = createClientLangChainTool(navTool, ctx, invoked) as {
      invoke: (input: Record<string, unknown>) => Promise<string>;
    };
    const first = await lcTool.invoke({ name: "camera-1" });
    const second = await lcTool.invoke({ name: "camera-2" });

    expect(calls).toEqual([{ name: "camera-1" }, { name: "camera-2" }]);
    expect(first).toContain("camera-1");
    expect(second).toContain("camera-2");
    expect(invoked).toEqual(["openPanel", "openPanel"]);
  });

  it("prevents client policy.approvedToolNames from bypassing risky tool confirmation", () => {
    const engine = new SpotlightPolicyEngine();
    const decision = engine.evaluate(mutateTool, {
      approvalMode: "on_risk",
      approvedToolNames: [mutateTool.name],
    });
    expect(decision.action).toBe("require_approval");
  });

  it("enforces scoped JWT subject isolation, production fail-closed auth, /ready probe, and hosted /voice-remote", async () => {
    await expect(
      buildServer({
        runManager: {} as RunManager,
        projectId: "demo",
        requireAuth: true,
      }),
    ).rejects.toThrow(/requires authentication/i);

    const durable = new SpotlightDurableState();
    const runs = new RunManager({
      project: {
        projectId: "demo",
        serverTools: [],
        knowledgeProvider: {
          id: "mock-kb",
          async search() {
            return [];
          },
          async checkReady() {
            return { ok: true, detail: "ready" };
          },
        },
      },
      model: new FakeToolCallingModel({}),
      router: {
        async route() {
          return {
            route: "knowledge",
            confidence: 1,
            reason: "test",
            requestedToolNames: [],
            explicitActionEvidence: null,
          };
        },
      },
      checkpointer: new MemorySaver(),
      store: new InMemoryStore(),
      durableState: durable,
    });
    const secret = "super-secret-jwt-key";
    const app = await buildServer({
      runManager: runs,
      projectId: "demo",
      jwtSecret: secret,
      durableState: durable,
    });

    try {
      const ready = await app.inject({ method: "GET", url: "/ready" });
      expect(ready.statusCode).toBe(200);
      expect(ready.json()).toMatchObject({
        ok: true,
        checks: {
          durableState: { ok: true },
          knowledge: { ok: true, provider: "mock-kb" },
        },
      });

      const remotePage = await app.inject({
        method: "GET",
        url: "/voice-remote?p=test-token",
      });
      expect(remotePage.statusCode).toBe(200);
      expect(remotePage.headers["content-type"]).toContain("text/html");
      expect(remotePage.body).toContain("手机语音遥控器");

      const unauth = await app.inject({ method: "GET", url: "/v1/threads" });
      expect(unauth.statusCode).toBe(401);

      const tokenA = signScopedJwt(
        { sub: "user-a", projectId: "demo", exp: Math.floor(Date.now() / 1000) + 3600 },
        secret,
      );
      const tokenB = signScopedJwt(
        { sub: "user-b", projectId: "demo", exp: Math.floor(Date.now() / 1000) + 3600 },
        secret,
      );

      const createA = await app.inject({
        method: "POST",
        url: "/v1/threads",
        headers: { authorization: `Bearer ${tokenA}` },
        payload: { projectId: "demo", threadId: "t-a" },
      });
      expect(createA.statusCode).toBe(200);

      // User B cannot see or access User A's thread.
      const listB = await app.inject({
        method: "GET",
        url: "/v1/threads",
        headers: { authorization: `Bearer ${tokenB}` },
      });
      expect(listB.json().threads).toEqual([]);

      const getB = await app.inject({
        method: "GET",
        url: "/v1/threads/t-a",
        headers: { authorization: `Bearer ${tokenB}` },
      });
      expect(getB.statusCode).toBe(404);
    } finally {
      await app.close();
      durable.close();
    }
  });

  it("streams item.delta chunks, preserves server tools in prepareRunSkills, and falls back from empty knowledge to web search", async () => {
    const skills = prepareRunSkills(
      [
        {
          name: "skill.chain",
          description: "先查规范再开面板",
          dependencies: {
            tools: ["project_knowledge_search", navTool.name],
          },
          workflow: "knowledge_then_action",
        },
      ],
      [navTool],
    );
    expect(skills[0]?.allowedTools).toContain("project_knowledge_search");
    expect(skillDeclaresKnowledgeThenAction(skills[0]!, [navTool])).toBe(true);

    let weatherInvokedWithQuery = false;
    let webFallbackCalled = false;
    const deltas: string[] = [];
    const streamingModel = {
      async *stream() {
        yield new AIMessageChunk({
          content: "分段",
          usage_metadata: { input_tokens: 12, output_tokens: 4, total_tokens: 16 },
        });
        yield new AIMessageChunk({ content: "回答" });
      },
      async invoke() {
        return new AIMessage("fallback");
      },
    };

    const project: ProjectPack = {
      projectId: "demo",
      knowledgeProvider: {
        id: "yuxi",
        async search() {
          return []; // Empty knowledge triggers automatic web fallback.
        },
      },
      webSearchProvider: {
        id: "hikari",
        async search() {
          webFallbackCalled = true;
          return [{ title: "公开资料", content: "这是兜底检索内容" }];
        },
      },
      serverTools: [
        {
          name: "query_project_weather",
          description: "查询项目天气",
          schema: {
            type: "object",
            properties: { date: { type: "string" } },
            required: ["date"],
            additionalProperties: false,
          },
          metadata: { domain: "project", effect: "read", risk: "low" },
          async invoke(input) {
            if ("query" in input) weatherInvokedWithQuery = true;
            return { sunny: true };
          },
        },
      ],
    };

    const runCtx: RunContext = {
      request: { projectId: "demo", sessionId: "s-stream", userQuestion: "介绍一下项目背景" },
      runId: "r-stream",
      project,
      host: {
        async request() {
          throw new Error("should not call host");
        },
      },
      signal: new AbortController().signal,
    };

    const result = await runSpotlightGraph(runCtx, {
      model: streamingModel as never,
      router: {
        async route() {
          return {
            route: "knowledge",
            confidence: 1,
            reason: "info",
            requestedToolNames: [],
            explicitActionEvidence: null,
            knowledgeSource: "knowledge",
          };
        },
      },
      checkpointer: new MemorySaver(),
      store: new InMemoryStore(),
      onAssistantDelta: (d) => deltas.push(d),
    });

    expect(weatherInvokedWithQuery).toBe(false);
    expect(webFallbackCalled).toBe(true);
    expect(deltas).toEqual(["分段", "回答"]);
    expect(result.assistantReply).toBe("分段回答");
  });
});
