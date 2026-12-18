// @vitest-environment jsdom
import { describe, expect, it, afterEach } from "vitest";
import { createApp, defineComponent, h, nextTick, ref, withDirectives } from "vue";
import { createPinia } from "pinia";
import {
  clearAutoDiscoveredToolsForTests,
  spotlightExpose,
} from "@inupedia/spotlight-client";
import {
  createSpotlight,
  getSpotlightClientTools,
  useSpotlight,
  useSpotlightContext,
  useSpotlightResource,
  vSpotlight,
} from "../src/index.js";
import {
  composeEffectiveUiContext,
  resetDynamicScopeForTests,
} from "../src/runtime/dynamicScope.js";
import { resetSpotlightRuntimeForTests } from "../src/testing/index.js";

afterEach(() => {
  resetSpotlightRuntimeForTests();
  resetDynamicScopeForTests();
  clearAutoDiscoveredToolsForTests();
});

describe("Spotlight 1.0 L0-L3 Progressive Frontend SDK", () => {
  it("L0: initializes in 5 lines with router auto-navigation and live route context", async () => {
    const currentPath = ref("/home");
    const pushedPaths: string[] = [];
    const mockRouter = {
      currentRoute: ref({
        path: "/home",
        name: "Home",
        meta: { title: "工程总览" },
      }),
      getRoutes: () => [
        { path: "/home", name: "Home", meta: { title: "工程总览" } },
        { path: "/monitor", name: "Monitor", meta: { title: "视频监控" } },
      ],
      async push(to: string | Record<string, unknown>) {
        const next = typeof to === "string" ? to : "/monitor";
        pushedPaths.push(next);
        currentPath.value = next;
        mockRouter.currentRoute.value = {
          path: next,
          name: "Monitor",
          meta: { title: "视频监控" },
        };
      },
    };

    const app = createApp({ render: () => h("div") });
    app.use(createPinia());
    app.use(
      createSpotlight({
        router: mockRouter,
        server: "http://localhost:8787",
        projectId: "demo-l0",
        enabled: false,
      }),
    );

    const registry = getSpotlightClientTools();
    expect(registry.has("navigateToRoute")).toBe(true);
    const navOut = await registry.execute("navigateToRoute", {
      path: "/monitor",
    });
    expect(pushedPaths).toEqual(["/monitor"]);
    expect(navOut).toMatchObject({ ok: true, path: "/monitor", title: "视频监控" });
    expect(composeEffectiveUiContext()).toMatchObject({
      route: { path: "/monitor", title: "视频监控" },
    });
  });

  it("L1 + L2: dynamically mounts/unmounts component-scoped useSpotlight tools & context slices", async () => {
    let adjustedHour: number | null = null;
    const showLudingDialog = ref(false);

    spotlightExpose({
      openLudingPreview: {
        description: "打开泸定取水口三维实景预览",
        handler: () => {
          showLudingDialog.value = true;
          return { opened: true };
        },
      },
    });

    const LudingDialog = defineComponent({
      setup() {
        useSpotlightContext("luding", () => ({ sunHour: adjustedHour ?? 12 }));
        useSpotlight({
          adjustLudingEnvironment: {
            description: "调整泸定太阳时间",
            params: {
              hour: { type: "number", required: true, description: "小时(0-24)" },
            },
            handler: ({ hour }: { hour: number }) => {
              adjustedHour = hour;
              return { hour };
            },
          },
        });
        return () => h("div", "Luding 3D");
      },
    });

    const Root = defineComponent({
      setup() {
        return () =>
          h("div", [showLudingDialog.value ? h(LudingDialog) : null]);
      },
    });

    const container = document.createElement("div");
    const app = createApp(Root);
    app.use(createPinia());
    app.use(
      createSpotlight({
        server: "http://localhost:8787",
        projectId: "ydjm-test",
        enabled: false,
      }),
    );
    app.mount(container);

    const registry = getSpotlightClientTools();
    expect(registry.has("openLudingPreview")).toBe(true);
    expect(registry.has("adjustLudingEnvironment")).toBe(false);

    // Step 1: Agent opens Luding dialog
    await registry.execute("openLudingPreview", {});
    await nextTick();

    // Step 2: Luding tools & context are now dynamically mounted!
    expect(getSpotlightClientTools().has("adjustLudingEnvironment")).toBe(true);
    await getSpotlightClientTools().execute("adjustLudingEnvironment", {
      hour: 17,
    });
    expect(adjustedHour).toBe(17);
    expect(composeEffectiveUiContext()).toMatchObject({
      luding: { sunHour: 17 },
    });

    // Closing dialog unmounts Luding-only tools automatically
    showLudingDialog.value = false;
    await nextTick();
    expect(getSpotlightClientTools().has("adjustLudingEnvironment")).toBe(
      false,
    );
    app.unmount();
  });

  it("L2: binds reactive arrays via useSpotlightResource with fuzzy search and ambiguous candidate return", async () => {
    let playedId = "";
    const channels = ref([
      {
        id: "cam-1",
        name: "钢筋棚加工区1",
        aliases: ["钢筋棚1号"],
        isAvailable: true,
      },
      {
        id: "cam-2",
        name: "钢筋棚加工区2",
        aliases: ["钢筋棚2号"],
        isAvailable: true,
      },
      {
        id: "cam-3",
        name: "泸定取水口坝顶",
        aliases: ["取水口"],
        isAvailable: false,
      },
    ]);

    useSpotlightResource("video", channels, {
      description: "现场视频监控通道",
      available: (c) => c.isAvailable,
      actions: {
        play: {
          toolName: "playVideoFullscreen",
          description: "全屏播放指定监控通道",
          handler: (cam) => {
            playedId = cam.id;
            return { playing: cam.id };
          },
        },
      },
    });

    const app = createApp({ render: () => h("div") });
    app.use(createPinia());
    app.use(
      createSpotlight({
        server: "http://localhost:8787",
        projectId: "ydjm-video-test",
        enabled: false,
      }),
    );

    const registry = getSpotlightClientTools();
    const searchRes = await registry.execute("video_search", {
      query: "钢筋棚",
    });
    expect(searchRes).toMatchObject({
      total: 2,
      availableTotal: 2,
    });

    // Ambiguous query returns structured RESOURCE_AMBIGUOUS so DSH triggers ask_user_question
    const ambigRes = await registry.execute("playVideoFullscreen", {
      query: "钢筋棚加工区",
    });
    expect(ambigRes).toMatchObject({
      ok: false,
      code: "RESOURCE_AMBIGUOUS",
    });

    // Exact chosen candidate plays immediately
    const playRes = await registry.execute("playVideoFullscreen", {
      query: "钢筋棚加工区2",
    });
    expect(playRes).toEqual({ playing: "cam-2" });
    expect(playedId).toBe("cam-2");
  });

  it("L1: v-spotlight directive exposes visible button click on mount and cleans up on unmount", async () => {
    let legendOpen = false;
    const Comp = defineComponent({
      setup() {
        return () =>
          withDirectives(
            h(
              "button",
              {
                id: "map-legend-toggle",
                onClick: () => {
                  legendOpen = !legendOpen;
                },
              },
              "图例",
            ),
            [[vSpotlight, { name: "toggleMapLegend", description: "展开地图图例" }]],
          );
      },
    });

    const container = document.createElement("div");
    const app = createApp(Comp);
    app.use(createPinia());
    app.use(
      createSpotlight({
        server: "http://localhost:8787",
        projectId: "directive-test",
        enabled: false,
      }),
    );
    app.mount(container);

    expect(getSpotlightClientTools().has("toggleMapLegend")).toBe(true);
    await getSpotlightClientTools().execute("toggleMapLegend", {});
    expect(legendOpen).toBe(true);

    app.unmount();
    expect(getSpotlightClientTools().has("toggleMapLegend")).toBe(false);
  });
});
