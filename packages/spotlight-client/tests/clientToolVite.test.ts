import { describe, expect, it } from "vitest";
import { getClientToolDescriptor } from "../src/clientTool.js";
import { defineResourceProvider } from "../src/resourceProvider.js";
import { transformSpotlightClientTools } from "../src/vite/spotlightClientTools.js";

describe("spotlightClientTools", () => {
  it("infers export name, JSDoc and schemas", () => {
    const source = `
      import { defineClientTool } from "@inupedia/spotlight-client";
      /** Open the specified video. */
      export const openVideo = defineClientTool(
        async ({ videoId }: { videoId: string }): Promise<void> => {},
      );
    `;
    const result = transformSpotlightClientTools(
      source,
      "/app/src/tools/video.ts",
    );
    expect(result?.code).toContain('name:"openVideo"');
    expect(result?.code).toContain('description:"Open the specified video."');
    expect(result?.code).toContain('"videoId":{"type":"string"}');
  });

  it("infers local type aliases, interfaces, numeric unions, utility types, and (input, ctx) handlers", () => {
    const source = `
      import { defineClientTool, type ClientToolExecutionContext } from "@inupedia/spotlight-client";
      type SceneLevel = 1 | 2 | 3;
      interface VideoInput {
        videoId: string;
        level?: SceneLevel;
      }
      /** Open video. */
      export const openVideo = defineClientTool(
        async (input: Partial<VideoInput>, ctx?: ClientToolExecutionContext): Promise<void> => {
          ctx?.reportProgress("opening");
        },
      );
    `;
    const descriptors: Array<Record<string, unknown>> = [];
    const result = transformSpotlightClientTools(
      source,
      "/app/src/tools/video.ts",
      (descriptor) => descriptors.push(descriptor),
    );
    expect(result?.code).toContain('name:"openVideo"');
    expect(descriptors[0]?.inputSchema).toEqual({
      type: "object",
      properties: {
        videoId: { type: "string" },
        level: { type: "integer", enum: [1, 2, 3] },
      },
      additionalProperties: false,
    });
  });

  it("fails unsupported inferred types with an escape-hatch message", () => {
    const source = `
      import { defineClientTool } from "@inupedia/spotlight-client";
      type VideoInput = { startAt: Date };
      /** Open video. */
      export const openVideo = defineClientTool(async (input: VideoInput) => {});
    `;
    expect(() =>
      transformSpotlightClientTools(source, "/app/src/tools/video.ts"),
    ).toThrow(/Add \{ schema:/);
  });

  it("emits explicit risk and replay metadata into the production descriptor", () => {
    const source = `
      import { defineClientTool } from "@inupedia/spotlight-client";
      /** Delete a remote video. */
      export const deleteVideo = defineClientTool(
        async ({ videoId }: { videoId: string }): Promise<void> => {},
        {
          sideEffect: "external",
          replayPolicy: "never",
          riskLevel: "high",
          requiresConfirmation: true,
          maxOutputBytes: 1024,
        },
      );
    `;
    const descriptors: Array<Record<string, unknown>> = [];
    transformSpotlightClientTools(
      source,
      "/app/src/tools/video.ts",
      (descriptor) => descriptors.push(descriptor),
    );
    expect(descriptors).toEqual([
      expect.objectContaining({
        name: "deleteVideo",
        sideEffect: "external",
        replayPolicy: "never",
        riskLevel: "high",
        requiresConfirmation: true,
        maxOutputBytes: 1024,
      }),
    ]);
  });

  it("emits build descriptors for Resource Provider search, get and actions", () => {
    const source = `
      import { defineResourceProvider } from "@inupedia/spotlight-client";
      export const videos = defineResourceProvider({
        namespace: "video",
        description: "video channels",
        async search() { return { items: [] }; },
        async get(id: string) { return null; },
        actions: {
          play: {
            toolName: "playVideoFullscreen",
            description: "Play one video channel",
            async handler() {},
          },
        },
      });
    `;
    const descriptors: Array<Record<string, unknown>> = [];
    const result = transformSpotlightClientTools(
      source,
      "/app/src/resources/videos.ts",
      (descriptor) => descriptors.push(descriptor),
    );
    expect(result).toBeNull();
    expect(descriptors.map((descriptor) => descriptor.name)).toEqual([
      "video_search",
      "video_get",
      "playVideoFullscreen",
    ]);
    expect(descriptors[0]).toMatchObject({
      namespace: "video",
      deferLoading: true,
      resource: { operation: "search", inputKey: "query" },
    });
    expect(descriptors[0]?.inputSchema).not.toHaveProperty("required");
    expect(descriptors[2]).toMatchObject({
      tier: "navigate",
      inputSchema: { required: ["query"] },
      resource: { operation: "action", action: "play" },
    });
    const runtimeProvider = defineResourceProvider({
      namespace: "video",
      description: "video channels",
      async search() {
        return { items: [] };
      },
      async get() {
        return null;
      },
      actions: {
        play: {
          toolName: "playVideoFullscreen",
          description: "Play one video channel",
          async handler() {},
        },
      },
    });
    const jsonValue = (value: unknown) => JSON.parse(JSON.stringify(value));
    expect(jsonValue(descriptors)).toEqual(
      jsonValue(runtimeProvider.tools.map(getClientToolDescriptor)),
    );
  });

  it("extracts zero-wrapper @spotlight JSDoc functions with scalar, union, optional, and @confirm tags", () => {
    const source = `
      type LineKey = "main" | "south" | "north";

      /**
       * 一键显示或隐藏全部生态敏感区图层
       * @spotlight
       * @param visible 是否显示全部生态敏感区图层
       */
      export function setAllEcologyLayersVisibility(visible: boolean) {
        return visible;
      }

      /**
       * 控制输水线路图层显隐
       * @spotlight
       */
      export const setLineLayersVisibility = (line: LineKey, visible = true) => {
        return { line, visible };
      };

      /**
       * 删除测试标记数据
       * @spotlight
       * @confirm
       */
      export async function clearAllMarkers(reason?: string) {
        return reason;
      }
    `;
    const descriptors: Array<Record<string, unknown>> = [];
    const transformed = transformSpotlightClientTools(
      source,
      "/app/src/project/mapLayers.ts",
      (d) => descriptors.push(d),
    );
    expect(transformed?.code).toContain("__spotlightAutoReg");
    expect(descriptors).toHaveLength(3);
    expect(descriptors[0]).toMatchObject({
      name: "setAllEcologyLayersVisibility",
      description: "一键显示或隐藏全部生态敏感区图层",
      inputSchema: {
        type: "object",
        properties: {
          visible: {
            type: "boolean",
            description: "是否显示全部生态敏感区图层",
          },
        },
        required: ["visible"],
        additionalProperties: false,
      },
      requiresConfirmation: false,
    });
    expect(descriptors[1]).toMatchObject({
      name: "setLineLayersVisibility",
      inputSchema: {
        type: "object",
        properties: {
          line: { type: "string", enum: ["main", "south", "north"] },
          visible: { type: "boolean" },
        },
        required: ["line"],
      },
    });
    expect(descriptors[2]).toMatchObject({
      name: "clearAllMarkers",
      requiresConfirmation: true,
      riskLevel: "high",
      tier: "mutate",
    });
  });

  it("extracts schemas from spotlightExpose({ fnA, fnB }) without wrapper boilerplate", () => {
    const source = `
      import { spotlightExpose } from "@inupedia/spotlight";

      /** 返回项目主场景 */
      function resetToHome() {}

      /** 切换到指定中场景 */
      function ensureMidScene(sceneId: "hydraulic" | "tunnel", animate?: boolean) {
        return { sceneId, animate };
      }

      export default spotlightExpose({
        resetToHome,
        ensureMidScene,
      });
    `;
    const descriptors: Array<Record<string, unknown>> = [];
    const transformed = transformSpotlightClientTools(
      source,
      "/app/src/spotlight.expose.ts",
      (d) => descriptors.push(d),
    );
    expect(transformed?.code).toContain("__spotlightDefineTool");
    expect(descriptors.map((d) => d.name)).toEqual([
      "resetToHome",
      "ensureMidScene",
    ]);
    expect(descriptors[1]).toMatchObject({
      name: "ensureMidScene",
      description: "切换到指定中场景",
      inputSchema: {
        type: "object",
        properties: {
          sceneId: { type: "string", enum: ["hydraulic", "tunnel"] },
          animate: { type: "boolean" },
        },
        required: ["sceneId"],
      },
    });
  });

  it("supports .vue SFC useSpotlight, useSpotlightResource, @tier query, and optional onProgress callbacks", () => {
    const tsSource = `
      /**
       * 查询气体监测数据
       * @spotlight getGasInfo
       * @tier query
       */
      export async function fetchGasData() {
        return { co: 12 };
      }

      /**
       * 打开施工进度面板
       * @spotlight openConstructionProgress
       */
      export async function openConstructionProgressPanel(
        onProgress?: (summary: string) => void,
      ) {
        onProgress?.("loading");
      }
    `;
    const tsDescriptors: Array<Record<string, unknown>> = [];
    const tsOut = transformSpotlightClientTools(
      tsSource,
      "/app/src/actions.ts",
      (d) => tsDescriptors.push(d),
    );
    expect(tsOut?.code).toContain("__ctx?.reportProgress");
    expect(tsDescriptors).toEqual([
      expect.objectContaining({
        name: "getGasInfo",
        tier: "query",
        sideEffect: "none",
        replayPolicy: "safe",
      }),
      expect.objectContaining({
        name: "openConstructionProgress",
        tier: "navigate",
        sideEffect: "ui",
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
      }),
    ]);

    const vueSource = `<template>
  <dialog><button>Close</button></dialog>
</template>
<script setup lang="ts">
import { useSpotlight, useSpotlightResource } from "@inupedia/spotlight/vue";

/** 切换泸定视角 */
function setView(view: "overview" | "reset") {
  return { view };
}

useSpotlight({
  setLudingPreviewView: setView,
  selectEntryTab: {
    description: "切换人员或车辆页签",
    handler: ({ tab }: { tab: "personnel" | "vehicle" }) => ({ tab }),
  },
});

useSpotlightResource("video", [], {
  description: "现场视频监控通道",
  actions: {
    play: {
      toolName: "playVideoFullscreen",
      description: "播放指定监控通道",
      handler: (cam) => cam,
    },
  },
});
</script>`;
    const vueDescriptors: Array<Record<string, unknown>> = [];
    const vueOut = transformSpotlightClientTools(
      vueSource,
      "/app/src/LudingPreview.vue",
      (d) => vueDescriptors.push(d),
    );
    expect(vueOut?.code).toContain("<template>");
    expect(vueOut?.code).toContain("__spotlightDefineTool");
    expect(vueDescriptors.map((d) => d.name)).toEqual([
      "setLudingPreviewView",
      "selectEntryTab",
      "video_search",
      "playVideoFullscreen",
    ]);
    expect(vueDescriptors[0]).toMatchObject({
      name: "setLudingPreviewView",
      deferLoading: true,
      inputSchema: {
        type: "object",
        properties: {
          view: { type: "string", enum: ["overview", "reset"] },
        },
        required: ["view"],
      },
    });
    expect(vueDescriptors[1]).toMatchObject({
      name: "selectEntryTab",
      deferLoading: true,
      inputSchema: {
        type: "object",
        properties: {
          tab: { type: "string", enum: ["personnel", "vehicle"] },
        },
        required: ["tab"],
      },
    });
  });
});
