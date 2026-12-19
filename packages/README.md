# Inupedia Spotlight 1.2 SDK Packages

| Package | npm name | Role |
| --- | --- | --- |
| `spotlight` | `@inupedia/spotlight` | 统一多框架前端 SDK（`.`, `./core`, `./vue`, `./react`, `./vanilla`, `./ui`, `./plugins/voice`, `./plugins/avatar`, `./vite`, `./node`, `./protocol`, `./style.css`）及 `spotlight` CLI（`init` / `scan` / `generate --review` / `verify` / `report` / `project`） |
| `spotlight-protocol` | `@inupedia/spotlight-protocol` | Client / Server 共享 v1 协议、SSE、`activeToolRefs` 差量、有界工作流与项目管理 API 契约 |
| `spotlight-client` | `@inupedia/spotlight-client` | 框架无关共享 Scope/执行器（`/core`）、Shadow DOM 按需 UI（`/ui`）、HTML/AntD 语义适配器（`/adapters`）、Vite AST 与构建期 Skill 编译器（`/vite`）及 Node 扫描/CLI（`/node`） |
| `spotlight-vue` | `@inupedia/spotlight-vue` | Vue 3.4/3.5 适配层、`createSpotlight`、`useSpotlight`、`useSpotlightResource`、`elementPlusAdapter` 与按需 UI 挂载 |
| `spotlight-server` | `@inupedia/spotlight-server` | 基于 `@deepseek-ai/dsh` 的单/多项目无头 Agent Server、差量协议追踪、有界工作流、RBAC 管理 API 与独立 `/admin` 管理控制台 |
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
