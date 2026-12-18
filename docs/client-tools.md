# Spotlight 1.0 前端低侵入接入指南（L0–L3）

Spotlight 1.0 采用 **DSH 无头 Agent 运行时 + 渐进式 L0–L3 前端能力协议**。默认情况下，接入一个现有 Vue 3 + Vite 应用**不需要修改任何业务视图、Store 或 Service 源码（0 业务文件侵入）**，也不再需要手写 `.inupedia/skills/**/SKILL.md`。

## 1. 安装统一 SDK

```bash
pnpm add @inupedia/spotlight
```

非 Vue 项目（React / 原生 TS 等无头接入）可安装框架无关核心包：

```bash
pnpm add @inupedia/spotlight-client @inupedia/spotlight-protocol
```

## 2. 配置 Vite 编译期推导（`vite.config.ts`）

```ts
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import { spotlightVitePlugin } from "@inupedia/spotlight/vite";

const frontendBuildId = process.env.GIT_SHA ?? "local-dev";

export default defineConfig({
  plugins: [
    vue(),
    spotlightVitePlugin({
      projectId: "my-console",
      frontendBuildId,
    }),
  ],
  define: {
    "import.meta.env.VITE_BUILD_SHA": JSON.stringify(frontendBuildId),
  },
});
```

`spotlightVitePlugin` 会在构建期自动扫描根目录 `spotlight.config.ts` 及标注模块，跨文件解析被引用业务函数的 TypeScript 参数类型与位置参数映射，并输出可信能力清单 `dist/spotlight-client-manifest.json`。

## 3. L0 + L1：两步启动路由导航与 Element Plus 安全适配（`src/main.ts`）

```ts
import { createApp } from "vue";
import { createSpotlight, elementPlusAdapter } from "@inupedia/spotlight";
import "@inupedia/spotlight/style.css";
import "../spotlight.config";
import App from "./App.vue";
import router from "./router";

createApp(App)
  .use(router)
  .use(
    createSpotlight({
      projectId: import.meta.env.VITE_SPOTLIGHT_PROJECT_ID ?? "my-console",
      serverUrl: import.meta.env.VITE_SPOTLIGHT_SERVER_URL ?? "/spotlight-api",
      apiKey: import.meta.env.VITE_SPOTLIGHT_API_KEY,
      frontendBuildId: import.meta.env.VITE_BUILD_SHA,
      router, // L0：自动发现静态路由 + 登录后 router.addRoute 动态权限路由
      adapters: [elementPlusAdapter()], // L1：零业务改动读取表格/弹窗、切换 Tab、填充筛选框（默认拦截删除/提交/危险按钮）
      // 微前端或同页多实例场景开启严格隔离：
      // isolateAutoDiscovered: true,
      // 有稳定登录用户 ID 时开启跨会话长期记忆（切勿传入会轮换的 access token）：
      // getMemorySubjectId: () => authStore.userId || undefined,
    }),
  )
  .mount("#app");
```

## 4. L2：集中式零业务改动绑定（`spotlight.config.ts`）

直接在项目根目录创建 `spotlight.config.ts`，引用已有的 Store Action 或 API Service 函数，**原业务文件 0 行修改**：

```ts
import { defineSpotlightBindings } from "@inupedia/spotlight";
import { getProgressSummary, filterSectionByStatus, archiveReport } from "@/api/progress";

export default defineSpotlightBindings({
  getProgressSummary: {
    description: "读取当前工程进度与投资统计概览",
    handler: getProgressSummary,
  },
  filterSectionByStatus: {
    description: "按施工状态筛选标段列表",
    handler: filterSectionByStatus,
  },
  // 高风险或写操作必须显式声明 confirm: true，触发内置确认卡片与服务端 inputDigest 双端 fail-closed 校验
  archiveReport: {
    description: "归档指定月度进度报表",
    handler: archiveReport,
    confirm: true,
  },
});
```

### 动态实体目录（摄像头、图层、工单、资产）

面对几十到上万条动态实体，不要塞进提示词，使用 `useSpotlightResource` 或 `defineResourceProvider` 按需检索、别名消歧（重名时自动联动 DSH `ask_user_question` 交互卡片）：

```ts
import { useSpotlightResource } from "@inupedia/spotlight";

useSpotlightResource({
  name: "video",
  description: "现场视频监控通道目录",
  items: () => videoCatalog,
  getId: (item) => item.id,
  getLabel: (item) => item.name,
  getAliases: (item) => item.aliases,
  onFocus: async (item) => {
    await playVideoById(item.id);
  },
});
```

## 5. L3：GIS / BIM / 3D 异步页面就绪门禁（`useSpotlightReady`）

在 Cesium、Three.js 或重型异步大屏页面中，路由跳转或图层调用往往伴随异步加载与相机飞行。在场景组件中注册 `useSpotlightReady`，Spotlight 会在每次路由跳转和工具执行后自动等待场景就绪，再采集最新 `uiContext` 回传给 DSH Agent：

```ts
import { useSpotlightReady } from "@inupedia/spotlight";

useSpotlightReady(() => cesiumStore.tilesLoaded && !cesiumStore.cameraFlying, {
  label: "cesium-main-scene",
  timeoutMs: 8000,
});
```

## 6. 非 Vue / 无头接入（`createSpotlightAppClient`）

```ts
import { createSpotlightAppClient, defineTool } from "@inupedia/spotlight-client";

const getSummary = defineTool({
  name: "getSummary",
  description: "读取当前统计摘要",
  tier: "context",
  sideEffect: "none",
  replayPolicy: "safe",
  riskLevel: "low",
  schema: {
    input: { type: "object", properties: {}, additionalProperties: false },
  },
  handler: async () => fetchSummary(),
});

const client = createSpotlightAppClient({
  serverUrl: "/spotlight-api",
  projectId: "my-console",
  tools: [getSummary],
  // 所有 confirm/mutate 工具在无头模式下同样默认 fail-closed，必须提供 onApprovalRequest 才会批准执行
  onApprovalRequest: async (req) => window.confirm(`确认执行 ${req.toolName}？`),
});

const thread = client.thread();
const answer = await thread.run("查看当前统计摘要");
```

## 7. 静态扫描与 11 项接入成本审计 CLI

在业务仓库根目录随时执行：

```bash
# 静态扫描 L0 路由、L1 Element Plus 组件、L2/GATED 候选函数与 L3 GIS/3D 模块
npx spotlight scan

# 生成 11 项接入成本与安全审计报告
npx spotlight report --out INTEGRATION_REPORT.md
```
