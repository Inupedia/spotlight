# Spotlight 1.0 Templates

Use these templates as **shape only**. Always ground imports, route paths, and function names in the actual host codebase.

## 1. Centralized Zero-Business-Diff `spotlight.config.ts` (Recommended Default)

```ts
import { defineSpotlightBindings } from "@inupedia/spotlight";
import { listItems, getItemStats, focusItemOnView } from "@/api/items";

export default defineSpotlightBindings({
  listItems: {
    description: "按关键词和状态查询当前条目列表",
    handler: listItems,
  },
  getItemStats: {
    description: "读取当前统计汇总指标",
    handler: getItemStats,
  },
  focusItemOnView: {
    description: "在当前视图聚焦并高亮指定条目",
    handler: focusItemOnView,
  },
});
```

When an authorized write action is explicitly requested, mark `confirm: true`:

```ts
  archiveItem: {
    description: "归档指定条目",
    handler: archiveItem,
    confirm: true,
  },
```

## 2. Dynamic Catalog Resource (`useSpotlightResource` / `defineResourceProvider`)

```ts
import { useSpotlightResource } from "@inupedia/spotlight";

useSpotlightResource({
  name: "camera",
  description: "现场监控摄像头点位目录",
  items: () => cameraStore.cameras,
  getId: (c) => c.id,
  getLabel: (c) => c.name,
  getAliases: (c) => c.aliases ?? [],
  onFocus: async (camera) => {
    await cameraStore.openLivePlayer(camera.id);
  },
  actions: {
    close: {
      description: "关闭当前监控播放弹窗",
      handler: () => cameraStore.closeLivePlayer(),
    },
  },
});
```

## 3. Vue Entry Bootstrap (`src/main.ts`)

```ts
import { createApp } from "vue";
import { createSpotlight, elementPlusAdapter } from "@inupedia/spotlight";
import "@inupedia/spotlight/style.css";
import "../spotlight.config";
import App from "./App.vue";
import router from "./router";

const app = createApp(App);
app.use(router);
app.use(
  createSpotlight({
    projectId: import.meta.env.VITE_SPOTLIGHT_PROJECT_ID ?? "your-project-id",
    serverUrl: import.meta.env.VITE_SPOTLIGHT_SERVER_URL ?? "/spotlight-api",
    apiKey: import.meta.env.VITE_SPOTLIGHT_API_KEY,
    frontendBuildId: import.meta.env.VITE_BUILD_SHA,
    router,
    adapters: [elementPlusAdapter()],
    // Set isolateAutoDiscovered: true when embedding multiple Vue apps on one page
  }),
);
app.mount("#app");
```

## 4. L3 Async / GIS / 3D Readiness Gate (`useSpotlightReady`)

```ts
import { useSpotlightReady } from "@inupedia/spotlight";

useSpotlightReady(() => !sceneStore.isLoading && sceneStore.layersReady, {
  label: "3d-scene-ready",
  timeoutMs: 8000,
});
```

## 5. Non-Vite / Headless Explicit Tool (`defineTool`)

```ts
import { createSpotlightAppClient, defineTool } from "@inupedia/spotlight";

export const openItem = defineTool({
  name: "openItem",
  description: "按名称打开条目详情",
  tier: "navigate",
  sideEffect: "ui",
  replayPolicy: "never",
  riskLevel: "low",
  schema: {
    input: {
      type: "object",
      properties: { name: { type: "string", minLength: 1 } },
      required: ["name"],
      additionalProperties: false,
    },
  },
  handler: async ({ name }: { name: string }) => openItemByName(name),
});

export const spotlightClient = createSpotlightAppClient({
  projectId: "your-project-id",
  serverUrl: "/spotlight-api",
  tools: [openItem],
});
```
