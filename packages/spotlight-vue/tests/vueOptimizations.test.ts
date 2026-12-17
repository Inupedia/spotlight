import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { createApp } from "vue";
import { SpotlightVue } from "../src/plugin.js";
import { resetSpotlightRuntimeForTests } from "../src/testing/index.js";
import { defineTool } from "@inupedia/spotlight-client";
import { applyLifecycleEvent } from "../src/remote/runPipeline.js";
import { formatSpotlightKnowledgeMarkdown } from "../src/store/pipeline/spotlightMarkdown.js";
import { voiceRemotePageUrl, createVoiceRemoteSession } from "../src/avatar/voice/phonePairing.js";
import { usePhoneVoicePairing } from "../src/avatar/voice/usePhoneVoicePairing.js";
import type { HandlerApi } from "../src/store/pipeline/types.js";
import type { AgentStep } from "../src/store/types.js";

vi.mock("vue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue")>()),
  onUnmounted: vi.fn(),
}));

beforeEach(() => setActivePinia(createPinia()));
afterEach(() => {
  resetSpotlightRuntimeForTests();
  vi.unstubAllGlobals();
});

function createApi() {
  let steps: AgentStep[] = [];
  const api = {
    getSteps: () => steps,
    setSteps: (next: AgentStep[]) => {
      steps = next;
    },
    setStep: (id: string, status: AgentStep["status"], content?: string) => {
      steps = steps.map((step) =>
        step.id === id
          ? { ...step, status, ...(content === undefined ? {} : { content }) }
          : step,
      );
    },
    appendChunkToStep: (id: string, chunk: string) => {
      steps = steps.map((step) =>
        step.id === id
          ? { ...step, content: `${step.content ?? ""}${chunk}` }
          : step,
      );
    },
  } as unknown as HandlerApi;
  return { api, getSteps: () => steps };
}

describe("spotlight-vue optimizations", () => {
  it("streams item.delta tokens incrementally into active 回答 step before item.completed", async () => {
    const { api, getSteps } = createApi();
    await applyLifecycleEvent(api, {
      type: "turn.started",
      at: 1,
      seq: 1,
      threadId: "t1",
      turnId: "u1",
      turn: { id: "u1", threadId: "t1", status: "in_progress", startedAt: 1 },
    });
    await applyLifecycleEvent(api, {
      type: "item.delta",
      at: 2,
      seq: 2,
      threadId: "t1",
      turnId: "u1",
      itemId: "msg-1",
      itemType: "agent_message",
      delta: "引大济岷",
    });
    await applyLifecycleEvent(api, {
      type: "item.delta",
      at: 3,
      seq: 3,
      threadId: "t1",
      turnId: "u1",
      itemId: "msg-1",
      itemType: "agent_message",
      delta: "工程概况",
    });
    expect(getSteps().find((s) => s.id === "answer")).toEqual(
      expect.objectContaining({ status: "active", content: "引大济岷工程概况" }),
    );
    await applyLifecycleEvent(api, {
      type: "item.completed",
      at: 4,
      seq: 4,
      threadId: "t1",
      turnId: "u1",
      item: {
        id: "msg-1",
        type: "agent_message",
        text: "引大济岷工程概况。",
        status: "completed",
        startedAt: 2,
        completedAt: 4,
      },
    });
    expect(getSteps().find((s) => s.id === "answer")).toEqual(
      expect.objectContaining({ status: "done", content: "引大济岷工程概况。" }),
    );
  });

  it("formats LLM markdown cleanly without runtime prettier and preserves code blocks", async () => {
    const raw = [
      "概况介绍###核心指标",
      "总长261km-供水范围覆盖成都",
      "```ts",
      "const a = '###not-a-heading';",
      "```",
      "数据表| 名称 | 值 |",
      "| --- |",
      "| --- |",
      "| 长度 | 261km |",
    ].join("\n");
    const formatted = await formatSpotlightKnowledgeMarkdown(raw);
    expect(formatted).toContain("### 核心指标");
    expect(formatted).toContain("- 供水范围覆盖成都");
    expect(formatted).toContain("const a = '###not-a-heading';");
    expect(formatted).toContain("| 名称 | 值 |");
  });

  it("resolves server-hosted /voice-remote URLs cleanly for relative and absolute serverBase", async () => {
    expect(
      voiceRemotePageUrl(
        "tok-1",
        { origin: "https://map.example.com", pathname: "/web/app/" },
        { serverBase: "/spotlight-api", remotePagePath: "/voice-remote" },
      ),
    ).toBe("https://map.example.com/spotlight-api/voice-remote?p=tok-1");

    expect(
      voiceRemotePageUrl(
        "tok-2",
        { origin: "http://localhost:3000", pathname: "/" },
        { serverBase: "http://127.0.0.1:8787", remotePagePath: "/voice-remote" },
      ),
    ).toBe("http://127.0.0.1:8787/voice-remote?p=tok-2");

    const created = await createVoiceRemoteSession(async <T>() => ({
      token: "tok-3",
      expiresAt: 9999999999999,
      remotePagePath: "/voice-remote",
    }) as T);
    expect(created).toEqual({
      token: "tok-3",
      expiresAt: 9999999999999,
      remotePagePath: "/voice-remote",
    });
  });

  it("receives nested SSE status and utterance events in usePhoneVoicePairing without polling", async () => {
    const app = createApp({ template: "<div />" });
    app.use(createPinia());
    app.use(SpotlightVue, {
      config: {
        serverUrl: "/public/spotlight-api",
        projectId: "demo",
        tools: [
          defineTool({
            name: "ping",
            description: "ping",
            schema: { input: { type: "object", properties: {} }, output: { type: "null" } },
            handler: () => null,
          }),
        ],
      },
      enabled: false,
    });

    const future = Date.now() + 900_000;
    const encoder = new TextEncoder();
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/v1/voice-remote/sessions")) {
        return new Response(
          JSON.stringify({ token: "tok-sse", expiresAt: future, remotePagePath: "/voice-remote" }),
          { status: 200 },
        );
      }
      if (url.includes("/v1/voice-remote/sessions/tok-sse/events")) {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `event: status\ndata: ${JSON.stringify({ type: "status", phoneConnected: true, expiresAt: future })}\n\n` +
                    `event: utterance\ndata: ${JSON.stringify({ type: "utterance", utterance: { id: "u-1", text: "返回项目主场景", at: Date.now() } })}\n\n`,
                ),
              );
              controller.close();
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }
      return new Response(JSON.stringify({ utterances: [] }), { status: 200 });
    });
    vi.stubGlobal("window", {
      location: { origin: "https://map.example", pathname: "/map/" },
      setInterval: vi.fn(() => 1),
      clearInterval: vi.fn(),
    });
    vi.stubGlobal("fetch", fetchMock);

    const received: string[] = [];
    const pairing = usePhoneVoicePairing({
      enabled: true,
      onUtterance: async (text) => {
        received.push(text);
      },
    });
    pairing.openPanel();
    await pairing.ensureSession();
    await new Promise((r) => setTimeout(r, 50));

    expect(pairing.pairUrl.value).toContain("/public/spotlight-api/voice-remote?p=tok-sse");
    expect(pairing.phoneConnected.value).toBe(true);
    expect(received).toEqual(["返回项目主场景"]);
  });
});
