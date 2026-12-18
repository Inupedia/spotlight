import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createClientToolRegistry,
  createSpotlightAppClient,
  defineClientTool,
  defineResourceProvider,
  loadBundledSkillsFromGlob,
  parseSpotlightSkillMarkdown,
} from "../src/index.js";
import { validateSpotlightCapabilities } from "../src/node/index.js";
import { transformSpotlightClientTools } from "../src/vite/spotlightClientTools.js";

afterEach(() => vi.unstubAllGlobals());

describe("spotlight-client optimizations", () => {
  it("runs ensure() precondition, filters by when(), and passes reportProgress()", async () => {
    const order: string[] = [];
    const progress: string[] = [];
    const openCad = defineClientTool(
      async ({ target }: { target: string }, ctx) => {
        ctx?.reportProgress(`loading ${target}`);
        order.push(`handler:${target}`);
        return `ok:${target}`;
      },
      {
        name: "openCad",
        description: "Open CAD",
        schema: {
          input: {
            type: "object",
            properties: { target: { type: "string" } },
            required: ["target"],
            additionalProperties: false,
          },
          output: { type: "string" },
        },
        ensure: async () => {
          order.push("ensure:tab");
        },
        when: (ui) => ui.sceneLevel === 2,
      },
    );
    const registry = createClientToolRegistry([openCad]);
    expect(registry.getAvailableToolNames({ sceneLevel: 1 })).toEqual([]);
    expect(registry.getAvailableToolNames({ sceneLevel: 2 })).toEqual(["openCad"]);

    const result = await registry.execute(
      "openCad",
      { target: "tunnel-1" },
      { reportProgress: (msg) => progress.push(msg) },
    );
    expect(result).toBe("ok:tunnel-1");
    expect(order).toEqual(["ensure:tab", "handler:tunnel-1"]);
    expect(progress).toEqual(["loading tunnel-1"]);
  });

  it("supports extra typed parameters and ensure() on Resource Provider actions", async () => {
    const events: string[] = [];
    const videos = defineResourceProvider({
      namespace: "video",
      description: "video cameras",
      async search() {
        return { items: [{ id: "cam-1", name: "泸定取水口" }] };
      },
      actions: {
        play: {
          toolName: "playVideo",
          description: "Play camera stream",
          ensure: () => {
            events.push("ensure:video");
          },
          inputSchema: {
            properties: {
              fullscreen: { type: "boolean" },
            },
          },
          handler: (resource, params, ctx) => {
            ctx?.reportProgress("buffering");
            events.push(`${resource.id}:fs=${String(params.fullscreen)}`);
            return { played: resource.id, fullscreen: params.fullscreen };
          },
        },
      },
    });
    const registry = createClientToolRegistry(videos.tools);
    const out = await registry.execute("playVideo", {
      query: "泸定取水口",
      fullscreen: true,
    });
    expect(out).toEqual({ played: "cam-1", fullscreen: true });
    expect(events).toEqual(["ensure:video", "cam-1:fs=true"]);
  });

  it("infers cross-file imported types in Vite transform", () => {
    const dir = mkdtempSync(join(tmpdir(), "spotlight-vite-types-"));
    try {
      writeFileSync(
        join(dir, "shared.ts"),
        `export type MainTab = "safety" | "quality" | "progress";
export interface SwitchArgs { tab: MainTab; level?: 1 | 2 | 3; }`,
      );
      const toolSource = `
        import { defineClientTool } from "@inupedia/spotlight-client";
        import type { SwitchArgs } from "./shared";
        /** Switch tab. */
        export const switchTab = defineClientTool(async (args: SwitchArgs): Promise<void> => {});
      `;
      const descriptors: Array<Record<string, unknown>> = [];
      transformSpotlightClientTools(toolSource, join(dir, "tools.ts"), (d) =>
        descriptors.push(d),
      );
      expect(descriptors[0]?.inputSchema).toEqual({
        type: "object",
        properties: {
          tab: { type: "string", enum: ["safety", "quality", "progress"] },
          level: { type: "integer", enum: [1, 2, 3] },
        },
        required: ["tab"],
        additionalProperties: false,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("streams item.delta, sends progress + approval, and resolves dynamic getAuthToken", async () => {
    const encoder = new TextEncoder();
    const events = [
      {
        type: "turn.started",
        at: 1,
        seq: 1,
        threadId: "th-1",
        turnId: "tu-1",
        turn: { id: "tu-1", threadId: "th-1", status: "in_progress", startedAt: 1 },
      },
      {
        type: "item.started",
        at: 2,
        seq: 2,
        threadId: "th-1",
        turnId: "tu-1",
        item: {
          id: "call-1",
          type: "tool_call",
          tool: "dangerousTool",
          displayName: "高风险操作",
          target: "browser",
          arguments: { id: "x" },
          status: "waiting_for_client",
          startedAt: 2,
          clientRequest: {
            correlationId: "corr-1",
            dispatch: 1,
            approvalRequired: true,
            approvalReason: "需要确认",
            inputDigest: "digest-1",
          },
        },
      },
      {
        type: "item.delta",
        at: 3,
        seq: 3,
        threadId: "th-1",
        turnId: "tu-1",
        itemId: "msg-1",
        itemType: "agent_message",
        delta: "你好",
      },
      {
        type: "item.delta",
        at: 4,
        seq: 4,
        threadId: "th-1",
        turnId: "tu-1",
        itemId: "msg-1",
        itemType: "agent_message",
        delta: "世界",
      },
      {
        type: "turn.completed",
        at: 5,
        seq: 5,
        threadId: "th-1",
        turnId: "tu-1",
        turn: { id: "tu-1", threadId: "th-1", status: "completed", startedAt: 1 },
        finalResponse: "你好世界",
        summary: { items: 2, toolCalls: 1, hostDispatches: 1, hostRedispatches: 0, elapsedMs: 4 },
      },
    ];

    const calls: Array<{ url: string; auth?: string; body?: string }> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        url: String(url),
        auth: headers.Authorization,
        body: init?.body ? String(init.body) : undefined,
      });
      if (String(url).endsWith("/v1/initialize")) {
        return new Response(
          JSON.stringify({
            protocolVersion: "spotlight.app/1",
            serverInfo: { name: "test", version: "1", runtime: "langchain-langgraph" },
            projectId: "demo",
            acceptedManifestDigest: "d",
            capabilitySession: { id: "cap-1", projectId: "demo", manifestDigest: "d", createdAt: 1, expiresAt: 9999999999999 },
            capabilities: { transports: ["sse"], cancellation: true, threadResume: true, eventReplay: true },
            tools: [],
            skills: [],
          }),
          { status: 200 },
        );
      }
      if (String(url).endsWith("/v1/threads")) {
        return new Response(
          JSON.stringify({ thread: { id: "th-1", projectId: "demo", status: "idle", createdAt: 1 } }),
          { status: 200 },
        );
      }
      if (String(url).includes("/turns") && !String(url).includes("/events") && !String(url).includes("/tool-") && !String(url).includes("/approvals")) {
        return new Response(
          JSON.stringify({ turn: { id: "tu-1", threadId: "th-1", status: "in_progress", startedAt: 1 } }),
          { status: 200 },
        );
      }
      if (String(url).includes("/events")) {
        return new Response(
          new ReadableStream({
            start(controller) {
              for (const event of events) {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
              }
              controller.close();
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }
      if (String(url).includes("/approvals")) {
        return new Response(
          JSON.stringify({
            ok: true,
            status: "approved",
            correlationId: "corr-1",
            inputDigest: "digest-1",
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const deltas: string[] = [];
    const client = createSpotlightAppClient({
      serverUrl: "http://spotlight.test",
      projectId: "demo",
      getAuthToken: async () => "jwt-scoped-token",
      toolManifest: {
        protocolVersion: "spotlight.capabilities/1",
        projectId: "demo",
        frontendBuildId: "sha",
        manifestDigest: "d",
        tools: [],
      },
      approveTool: async () => true,
      executeTool: async ({ reportProgress }) => {
        reportProgress("正在执行高风险操作...");
        return { success: true, output: { done: true } };
      },
    });

    const result = await client.run("执行操作", {
      onDelta: (delta) => deltas.push(delta),
    });

    expect(deltas).toEqual(["你好", "世界"]);
    expect(result.finalResponse).toBe("你好世界");
    expect(calls.every((call) => call.auth === "Bearer jwt-scoped-token")).toBe(true);
    expect(calls.some((call) => call.url.endsWith("/v1/turns/tu-1/approvals"))).toBe(true);
    expect(calls.some((call) => call.url.endsWith("/v1/turns/tu-1/tool-progress"))).toBe(true);
    expect(calls.some((call) => call.url.endsWith("/v1/turns/tu-1/tool-results"))).toBe(true);
  });

  it("parses workflow frontmatter and validates cross-layer capability consistency", () => {
    const skill = parseSpotlightSkillMarkdown(
      `---
name: 进度播报
description: 先查知识再切换进度
workflow: knowledge_then_action
allowed-tools: [openProgress, project_knowledge_search]
capability-examples:
  - 查看施工进度
---
正文说明`,
      ".inupedia/skills/skill.progress/SKILL.md",
    );
    expect(skill.workflow).toBe("knowledge_then_action");
    expect(loadBundledSkillsFromGlob({
      "/app/.inupedia/skills/_template/SKILL.md": "---\nname: ignore\n---",
      "/app/.inupedia/skills/skill.progress/SKILL.md": "---\nname: 进度\nworkflow: action\n---",
    })).toHaveLength(1);

    const report = validateSpotlightCapabilities({
      tools: [{ name: "openProgress" }, { name: "orphanTool" }],
      skills: [
        skill,
        {
          name: "skill.spoken-briefing",
          description: "dup builtin",
          allowedTools: ["missingTool"],
        },
      ],
      uiPrompts: {
        capabilityHelpPatterns: ["有哪些监控可以看", "你能做什么"],
        suggestionChips: {
          "smallTab:site": ["目前有哪些监控可以看", "你能做什么"],
        },
      },
    });
    expect(report.valid).toBe(false);
    expect(report.errors.map((e) => e.code)).toEqual(
      expect.arrayContaining(["UNKNOWN_SKILL_TOOL", "CAPABILITY_HELP_CONFLICT"]),
    );
    expect(report.warnings.map((w) => w.code)).toEqual(
      expect.arrayContaining(["SHADOWED_BUILTIN_SKILL", "ORPHAN_TOOL"]),
    );
  });
});
