# Inupedia Spotlight 1.0 SDK Packages

| Package | npm name | Role |
| --- | --- | --- |
| `spotlight` | `@inupedia/spotlight` | 统一 L0–L3 前端 SDK（`.`, `./vue`, `./vite`, `./node`, `./protocol`, `./style.css`）及 `spotlight` CLI（`scan` / `report`） |
| `spotlight-protocol` | `@inupedia/spotlight-protocol` | Client / Server 共享 v1 协议、SSE 事件与审批契约 |
| `spotlight-client` | `@inupedia/spotlight-client` | 框架无关 Client Tool 运行时、统一 `turnDriver`、Vite 跨文件 TS 推导插件与 Node 静态扫描器 |
| `spotlight-vue` | `@inupedia/spotlight-vue` | Vue 3.4/3.5 UI Shell、`createSpotlight`、`SpotlightScope` 多实例隔离、`elementPlusAdapter`、`useSpotlightReady` |
| `spotlight-server` | `@inupedia/spotlight-server` | 基于 `@deepseek-ai/dsh` 的无头 Agent Server（可信能力清单防提权、双端 fail-closed 审批、SQLite 会话持久化与 TTL/LRU 回收） |
| `spotlight-memory` | `@inupedia/spotlight-memory` | 可选独立记忆原语包 |

## 零业务改动接入（Vue 3 + Vite）

```ts
// spotlight.config.ts
import { defineSpotlightBindings } from "@inupedia/spotlight";
import { listVideos, openVideo } from "@/service/video";

export default defineSpotlightBindings({
  listVideos: {
    description: "查询可用监控视频列表",
    handler: listVideos,
  },
  openVideo: {
    description: "按视频 ID 打开监控画面",
    handler: openVideo,
  },
});
```

```ts
// src/main.ts
import { createSpotlight, elementPlusAdapter } from "@inupedia/spotlight";
import "@inupedia/spotlight/style.css";
import "../spotlight.config";

app.use(
  createSpotlight({
    serverUrl: "/spotlight-api",
    projectId: "my-project",
    router,
    adapters: [elementPlusAdapter()],
  }),
);
```

非 Vue 项目可直接使用框架无关客户端 `createSpotlightAppClient`（共享同一套 fail-closed `turnDriver` 执行链路）。完整说明见 [前端低侵入接入指南](../docs/client-tools.md)。

## 构建与校验

```bash
pnpm install
pnpm build
pnpm test:ci
```

发布前由 CI 自动校验所有 package exports 与无 Node-only 浏览器泄漏（`smoke-package-imports.mjs`）。
