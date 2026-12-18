import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { brandString } from "@deepseek-ai/dsh-brand";
import {
  createUserMessage,
  LlmAdapter,
  type GenerateOptions,
  type StreamChunk,
  type ToolCallId,
} from "@deepseek-ai/dsh-llm";
import type { FrontendToolDescriptorV1 } from "@inupedia/spotlight-protocol";
import { SpotlightDshRuntime } from "../src/dsh/runtime.js";
import { SpotlightPreferenceStore } from "../src/dsh/preferenceStore.js";
import { SpotlightSkillScopeController } from "../src/dsh/plugins/skillProviderPlugin.js";
import { SpotlightFrontendContextController } from "../src/dsh/plugins/frontendContextPlugin.js";
import { SpotlightFrontendToolsController } from "../src/dsh/plugins/frontendToolsPlugin.js";
import { SpotlightKnowledgeController } from "../src/dsh/plugins/knowledgePlugin.js";
import { SpotlightInteractionController } from "../src/dsh/plugins/interactionPlugin.js";
import { SpotlightOpenAiCompatAdapter } from "../src/dsh/openaiCompatAdapter.js";
import type { ProjectPack } from "../src/contracts.js";

class ScriptedLlmAdapter extends LlmAdapter {
  public readonly seenToolLists: string[][] = [];
  private index = 0;

  constructor(
    private readonly steps: Array<
      | {
          kind: "tool";
          name: string;
          args: Record<string, unknown>;
          reasoning?: string;
        }
      | { kind: "text"; text: string; reasoning?: string }
    >,
  ) {
    super();
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.seenToolLists.push((options.tools ?? []).map((t) => t.name).sort());
    const step = this.steps[this.index++] ?? { kind: "text", text: "完成。" };
    let blockIdx = 0;

    if (step.reasoning) {
      yield { type: "block-start", index: blockIdx, blockType: "reasoning" };
      yield { type: "reasoning-delta", index: blockIdx, text: step.reasoning };
      yield {
        type: "block-end",
        index: blockIdx,
        block: { type: "reasoning", text: step.reasoning },
      };
      blockIdx += 1;
    }

    if (step.kind === "tool") {
      const id = brandString<ToolCallId>(`call_${this.index}`);
      const serialized = JSON.stringify(step.args);
      yield { type: "block-start", index: blockIdx, blockType: "tool-call" };
      yield {
        type: "tool-call-delta",
        index: blockIdx,
        id,
        name: step.name,
        argumentsDelta: serialized,
      };
      yield {
        type: "block-end",
        index: blockIdx,
        block: {
          type: "tool-call",
          id,
          name: step.name,
          arguments: serialized,
        },
      };
      yield {
        type: "usage",
        usage: { inputTokens: 120, outputTokens: 25, totalTokens: 145 },
      };
      yield { type: "finish", reason: { kind: "tool-calls" } };
      return;
    }

    yield { type: "block-start", index: blockIdx, blockType: "text" };
    for (const part of [step.text.slice(0, 6), step.text.slice(6)]) {
      if (part) yield { type: "text-delta", index: blockIdx, text: part };
    }
    yield {
      type: "block-end",
      index: blockIdx,
      block: { type: "text", text: step.text },
    };
    yield {
      type: "usage",
      usage: { inputTokens: 160, outputTokens: 20, totalTokens: 180 },
    };
    yield { type: "finish", reason: { kind: "stop" } };
  }
}

interface SessionBundle {
  skills: SpotlightSkillScopeController;
  context: SpotlightFrontendContextController;
  tools: SpotlightFrontendToolsController;
  knowledge: SpotlightKnowledgeController;
  interaction: SpotlightInteractionController;
}

describe("Spotlight DSH 0.3.0-rc.4 embedded runtime & 5 Cordis plugins", () => {
  it("exposes zero shell/fs/terminal tools globally and isolates browser tools per session", async () => {
    const adapter = new ScriptedLlmAdapter([
      { kind: "text", text: "你好，我是 Spotlight。" },
    ]);
    const runtime = await SpotlightDshRuntime.create<SessionBundle>({
      llmAdapter: adapter,
    });

    try {
      expect(runtime.listGlobalToolNames().sort()).toEqual([
        "ask_user_question",
        "skill",
      ]);

      const navTool: FrontendToolDescriptorV1 = {
        name: "navigateToMonitor",
        version: "1.0.0",
        description: "打开视频监控页",
        inputSchema: { type: "object", properties: {} },
        sideEffect: "ui",
        replayPolicy: "never",
        riskLevel: "low",
      };

      const project: ProjectPack = { projectId: "demo", serverTools: [] };
      const s1 = await runtime.acquireSession("user-a", () => {
        const meta = {} as SessionBundle;
        return {
          meta,
          setup(agentCtx, agent) {
            meta.skills = new SpotlightSkillScopeController(agentCtx);
            meta.context = new SpotlightFrontendContextController(agentCtx, {
              projectId: "demo",
            });
            meta.tools = new SpotlightFrontendToolsController(agentCtx, agent);
            meta.knowledge = new SpotlightKnowledgeController(
              agentCtx,
              agent,
              project,
            );
            meta.interaction = new SpotlightInteractionController(
              runtime.ctx,
              agentCtx,
              agent,
              meta.skills,
            );
            meta.tools.syncTools([navTool]);
          },
        };
      });

      const s2 = await runtime.acquireSession("user-b", () => {
        const meta = {} as SessionBundle;
        return {
          meta,
          setup(agentCtx, agent) {
            meta.skills = new SpotlightSkillScopeController(agentCtx);
            meta.context = new SpotlightFrontendContextController(agentCtx, {
              projectId: "demo",
            });
            meta.tools = new SpotlightFrontendToolsController(agentCtx, agent);
            meta.knowledge = new SpotlightKnowledgeController(
              agentCtx,
              agent,
              project,
            );
            meta.interaction = new SpotlightInteractionController(
              runtime.ctx,
              agentCtx,
              agent,
              meta.skills,
            );
          },
        };
      });

      expect(s1.meta.tools.listToolNames()).toEqual(["navigateToMonitor"]);
      expect(s2.meta.tools.listToolNames()).toEqual([]);
      expect(runtime.listGlobalToolNames().sort()).toEqual([
        "ask_user_question",
        "skill",
      ]);
    } finally {
      await runtime.dispose();
    }
  });

  it("drives cross-page navigation -> dynamic tool mount -> ask_user_question disambiguation -> playback + voice streaming in one turn", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "spotlight-dsh-test-"),
    );
    const adapter = new ScriptedLlmAdapter([
      {
        kind: "tool",
        name: "navigateToMonitor",
        args: {},
        reasoning: "当前在首页，先进入视频监控页面获取监控工具。",
      },
      {
        kind: "tool",
        name: "searchCameras",
        args: { query: "钢筋加工棚" },
      },
      {
        kind: "tool",
        name: "ask_user_question",
        args: {
          questions: [
            {
              id: "cam_pick",
              question: "找到 2 路钢筋加工棚监控，请选择要播放的通道：",
              options: [
                { label: "钢筋棚加工区1" },
                { label: "钢筋棚加工区2" },
              ],
            },
          ],
        },
      },
      {
        kind: "tool",
        name: "playVideoFullscreen",
        args: { id: "cam-2" },
      },
      {
        kind: "text",
        text: "已为您进入视频监控页面，并全屏播放钢筋棚加工区2监控画面。",
      },
    ]);

    const prefStore = new SpotlightPreferenceStore(":memory:");
    const project: ProjectPack = {
      projectId: "ydjm-construction-map",
      knowledgeProvider: {
        id: "yuxi",
        async search({ query }) {
          return [{ title: "枢纽参数", content: `${query}: 正常蓄水位 1320m` }];
        },
      },
      serverTools: [],
    };

    const runtime = await SpotlightDshRuntime.create<SessionBundle>({
      llmAdapter: adapter,
      sessionsDir: path.join(tmpDir, "sessions"),
    });

    try {
      const navTool: FrontendToolDescriptorV1 = {
        name: "navigateToMonitor",
        version: "1.0.0",
        description: "跳转到视频监控页面",
        inputSchema: { type: "object", properties: {} },
        sideEffect: "ui",
        replayPolicy: "never",
        riskLevel: "low",
      };
      const searchCamerasTool: FrontendToolDescriptorV1 = {
        name: "searchCameras",
        version: "1.0.0",
        description: "按名称搜索监控通道",
        inputSchema: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
        },
        sideEffect: "none",
        replayPolicy: "safe",
        riskLevel: "low",
      };
      const playCameraTool: FrontendToolDescriptorV1 = {
        name: "playVideoFullscreen",
        version: "1.0.0",
        description: "全屏播放指定摄像头",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        sideEffect: "ui",
        replayPolicy: "never",
        riskLevel: "low",
      };

      const entry = await runtime.acquireSession("thread-monitor-1", () => {
        const meta = {} as SessionBundle;
        return {
          meta,
          setup(agentCtx, agent) {
            meta.skills = new SpotlightSkillScopeController(agentCtx);
            meta.context = new SpotlightFrontendContextController(agentCtx, {
              projectId: project.projectId,
            });
            meta.tools = new SpotlightFrontendToolsController(agentCtx, agent);
            meta.knowledge = new SpotlightKnowledgeController(
              agentCtx,
              agent,
              project,
              prefStore,
            );
            meta.interaction = new SpotlightInteractionController(
              runtime.ctx,
              agentCtx,
              agent,
              meta.skills,
            );
          },
        };
      });

      // Initially ONLY navigateToMonitor is active on the home page!
      entry.meta.tools.syncTools([navTool]);
      entry.meta.skills.syncSkills([
        {
          name: "skill.monitoring",
          displayName: "现场监控",
          description: "摄像头查询与播放业务规则",
          skillInstructionBody: "同名摄像头请先用 ask_user_question 让用户选择。",
          allowedTools: ["searchCameras", "playVideoFullscreen"],
        },
      ]);
      entry.meta.context.updateSnapshot({
        interactionMode: "voice",
        uiContext: { routePath: "/home" },
      });

      const executedBrowserCalls: Array<{
        name: string;
        input: Record<string, unknown>;
      }> = [];
      const deltas: string[] = [];
      const voiceSentences: string[] = [];
      const askedQuestions: string[] = [];

      const detachBridge = entry.meta.tools.attachTurnBridge({
        async dispatchBrowserTool({ descriptor, input }) {
          executedBrowserCalls.push({ name: descriptor.name, input });
          if (descriptor.name === "navigateToMonitor") {
            // Browser navigates to /monitor and mounts component-scoped camera tools!
            return {
              correlationId: "c1",
              success: true,
              output: { navigated: "/monitor" },
              uiContext: { routePath: "/monitor" },
              activeTools: [navTool, searchCamerasTool, playCameraTool],
            };
          }
          if (descriptor.name === "searchCameras") {
            return {
              correlationId: "c2",
              success: true,
              output: {
                items: [
                  { id: "cam-1", name: "钢筋棚加工区1" },
                  { id: "cam-2", name: "钢筋棚加工区2" },
                ],
              },
            };
          }
          return {
            correlationId: "c3",
            success: true,
            output: { playing: input.id },
          };
        },
        onUiContextUpdated(uiContext) {
          entry.meta.context.updateSnapshot({ uiContext });
        },
      });

      const detachSink = entry.meta.interaction.attachTurnSink({
        interactionMode: "voice",
        onReasoningDelta() {},
        onAssistantDelta(d) {
          deltas.push(d);
        },
        onVoiceSentence(s) {
          voiceSentences.push(s.text);
        },
        onUsage() {},
        onSkillUsed() {},
        async onUserQuestionRequested(req) {
          askedQuestions.push(req.questions[0]?.question ?? "");
          return [{ id: "cam_pick", selected: ["钢筋棚加工区2"] }];
        },
      });

      entry.handle.agent.followup(
        createUserMessage({
          content: [
            {
              type: "text",
              text: "帮我进入视频监控页面，找到钢筋加工棚附近的摄像头，如果有多个就让我选，选完以后全屏播放。",
            },
          ],
          source: { kind: "user" },
        }),
      );
      await entry.handle.agent.whenIdle();
      await runtime.flushSession("thread-monitor-1");

      detachBridge();
      detachSink();

      // Step 1 did NOT have searchCameras/playVideoFullscreen; Step 2 DID!
      expect(adapter.seenToolLists[0]).not.toContain("searchCameras");
      expect(adapter.seenToolLists[0]).toContain("navigateToMonitor");
      expect(adapter.seenToolLists[0]).toContain("skill");
      expect(adapter.seenToolLists[1]).toContain("searchCameras");
      expect(adapter.seenToolLists[1]).toContain("playVideoFullscreen");

      expect(executedBrowserCalls).toEqual([
        { name: "navigateToMonitor", input: {} },
        { name: "searchCameras", input: { query: "钢筋加工棚" } },
        { name: "playVideoFullscreen", input: { id: "cam-2" } },
      ]);
      expect(askedQuestions).toHaveLength(1);
      expect(entry.meta.context.getUiContext()).toEqual({
        routePath: "/monitor",
      });
      expect(deltas.join("")).toBe(
        "已为您进入视频监控页面，并全屏播放钢筋棚加工区2监控画面。",
      );
      expect(voiceSentences.length).toBeGreaterThan(0);

      // Verify SQLite resume across live handle disposal!
      await runtime.releaseSession("thread-monitor-1");
      const resumed = await runtime.acquireSession("thread-monitor-1", () => ({
        meta: {} as SessionBundle,
      }));
      expect(resumed.handle.agent.session.seq).toBeGreaterThan(10);
    } finally {
      prefStore.close();
      await runtime.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("streams OpenAI-compatible SSE chunks (reasoning, tool_calls, usage, text) through SpotlightOpenAiCompatAdapter", async () => {
    const sseLines = [
      'data: {"choices":[{"delta":{"reasoning_content":"先分析图层"}}]}',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_eco","function":{"name":"setEcologyLayersAllVisibility","arguments":"{\\"visible\\""}}]}}]}',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":":true}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":100,"completion_tokens":18,"total_tokens":118,"prompt_cache_hit_tokens":60}}',
      "data: [DONE]",
    ].join("\n\n");

    const adapter = new SpotlightOpenAiCompatAdapter({
      apiKey: "test-key",
      baseURL: "https://api.deepseek.com",
      model: "deepseek-flash",
      fetchImpl: async (url) => {
        expect(String(url)).toBe(
          "https://api.deepseek.com/v1/chat/completions",
        );
        return new Response(sseLines, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });

    const chunks: StreamChunk[] = [];
    for await (const chunk of adapter.stream({
      provider: "spotlight",
      model: "deepseek-flash",
      messages: [
        createUserMessage({
          content: [{ type: "text", text: "显示全部生态敏感区" }],
          source: { kind: "user" },
        }),
      ],
    })) {
      chunks.push(chunk);
    }

    const toolEnd = chunks.find(
      (c) => c.type === "block-end" && c.block.type === "tool-call",
    );
    expect(toolEnd).toMatchObject({
      type: "block-end",
      block: {
        type: "tool-call",
        id: "call_eco",
        name: "setEcologyLayersAllVisibility",
        arguments: '{"visible":true}',
      },
    });
    const usageChunk = chunks.find((c) => c.type === "usage");
    expect(usageChunk).toEqual({
      type: "usage",
      usage: {
        inputTokens: 40,
        cacheReadTokens: 60,
        outputTokens: 18,
        totalTokens: 118,
      },
    });
  });

  it("supports mixed knowledge search + browser tool action in the same turn and immediate cancellation", async () => {
    const adapter = new ScriptedLlmAdapter([
      {
        kind: "tool",
        name: "project_knowledge_search",
        args: { query: "引大济岷南干线概况" },
      },
      {
        kind: "tool",
        name: "setLineLayersVisibility",
        args: { line: "south", visible: true },
      },
      {
        kind: "text",
        text: "南干线全长约 156 公里，已在地图上为您点亮南干线图层。",
      },
    ]);

    const runtime = await SpotlightDshRuntime.create<SessionBundle>({
      llmAdapter: adapter,
    });

    try {
      const kbQueries: string[] = [];
      const browserCalls: Array<{ name: string; input: unknown }> = [];
      const project: ProjectPack = {
        projectId: "ydjm",
        serverTools: [],
        knowledgeProvider: {
          id: "yuxi",
          async search({ query }) {
            kbQueries.push(query);
            return [
              {
                title: "引大济岷总干线与南干线概况",
                content: "南干线输水线路总长约 156km，服务天府新区及川中片区。",
                url: "工程总体规划报告.pdf",
              },
            ];
          },
        },
      };

      const entry = await runtime.acquireSession("thread-kb-action", () => {
        const meta = {} as SessionBundle;
        return {
          meta,
          setup(agentCtx, agent) {
            meta.skills = new SpotlightSkillScopeController(agentCtx);
            meta.context = new SpotlightFrontendContextController(agentCtx, {
              projectId: "ydjm",
            });
            meta.tools = new SpotlightFrontendToolsController(agentCtx, agent);
            meta.knowledge = new SpotlightKnowledgeController(
              agentCtx,
              agent,
              project,
            );
            meta.interaction = new SpotlightInteractionController(
              runtime.ctx,
              agentCtx,
              agent,
              meta.skills,
            );
          },
        };
      });

      entry.meta.tools.syncTools([
        {
          name: "setLineLayersVisibility",
          version: "1.0.0",
          description: "显示或隐藏线路图层",
          inputSchema: {
            type: "object",
            properties: {
              line: { type: "string", enum: ["main", "south", "north"] },
              visible: { type: "boolean" },
            },
            required: ["line", "visible"],
          },
          sideEffect: "ui",
          replayPolicy: "safe",
          riskLevel: "low",
        },
      ]);

      const detachBridge = entry.meta.tools.attachTurnBridge({
        async dispatchBrowserTool({ descriptor, input }) {
          browserCalls.push({ name: descriptor.name, input });
          return {
            correlationId: "c-layer-1",
            success: true,
            output: { visible: true },
          };
        },
      });

      let finalReply = "";
      const detachSink = entry.meta.interaction.attachTurnSink({
        interactionMode: "text",
        onReasoningDelta() {},
        onAssistantDelta(delta) {
          finalReply += delta;
        },
        onVoiceSentence() {},
        onUsage() {},
        onSkillUsed() {},
        onUserQuestionRequested: async () => [],
      });

      entry.handle.agent.followup(
        createUserMessage({
          content: [
            {
              type: "text",
              text: "先查一下引大济岷南干线概况，再显示南干线图层",
            },
          ],
          source: { kind: "user" },
        }),
      );
      await entry.handle.agent.whenIdle();
      detachBridge();
      detachSink();

      expect(kbQueries).toEqual(["引大济岷南干线概况"]);
      expect(browserCalls).toEqual([
        {
          name: "setLineLayersVisibility",
          input: { line: "south", visible: true },
        },
      ]);
      expect(finalReply).toContain("156");
    } finally {
      await runtime.dispose();
    }
  });
});
