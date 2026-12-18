<p align="center">
  <img src="./assets/readme/hero.png" width="100%" alt="Spotlight — one intelligent entry point for the whole frontend product">
</p>

<p align="center">
  <a href="./skills/spotlight-integrate/README.md"><strong>Integration Skill</strong></a>
  ·
  <a href="./docs/client-tools.md">Client Tools &amp; L0–L3 Guide</a>
  ·
  <a href="./docs/resource-providers.md">Resource Providers</a>
  ·
  <a href="./docs/server-deployment.md">Server Deployment</a>
  ·
  <a href="./docs/real-project-validation.md">Real-Project Validation</a>
  ·
  <a href="./packages/README.md">Packages</a>
</p>

## One entry point for the whole product

Spotlight is inspired by **Apple's Spotlight**: start with one universal entry point, express what you want in natural language, and let the system take you to the right page, insight, or capability.

**Spotlight 1.0** turns existing frontend applications into Agent-ready products **without rebuilding your UI or scattering Agent wrappers across business files**. It combines:

- **Progressive L0–L3 Frontend SDK (`@inupedia/spotlight`)** — zero-business-diff route discovery (`L0`), safe Element Plus UI inspection & tab/filter controls (`L1`), centralized cross-file TypeScript capability bindings in `spotlight.config.ts` (`L2`), dynamic Resource Providers, and `useSpotlightReady` async/GIS/BIM render gates (`L3`).
- **Headless DSH Agent Runtime (`@inupedia/spotlight-server`)** — powered by `@deepseek-ai/dsh` with native on-demand `search_tools`, interactive `ask_user_question` disambiguation, project knowledge/memory tools, SQLite session persistence with idle TTL/LRU management, trusted manifest anti-escalation, and fail-closed end-to-end tool approvals.

<p align="center">
  <img src="./assets/readme/demo.gif" width="100%" alt="Spotlight recognizes a request to view a camera and opens the matching live video in the host product">
</p>

> **The host product remains the single source of truth.** Router, Store, Service, GIS/BIM engines, media players, permissions, and business rules stay in your frontend application. Spotlight binds them cleanly and orchestrates multi-step intent safely.

## Progressive L0–L3 Zero-Invasion Integration

| Level | Integration Surface | Business Files Edited | Capabilities Unlocked |
| --- | --- | --- | --- |
| **L0** | `createSpotlight({ serverUrl, projectId, router })` | **0** (`main.ts` only) | Spotlight command shell, knowledge Q&A, static + post-login dynamic `router.addRoute` navigation |
| **L1** | `adapters: [elementPlusAdapter()]` | **0** | Read `<el-table>` / dialogs, switch `<el-tabs>`, fill filter inputs; danger/submit buttons blocked by default |
| **L2** | `spotlight.config.ts` (`defineSpotlightBindings`) + Resources | **0** | Build-time cross-file TS schema inference for existing Store/API functions + dynamic catalog search |
| **GATED** | `confirm: true` on approved mutating bindings | **0** | Built-in interactive approval card + fail-closed client/server `inputDigest` verification |
| **L3** | `useSpotlightReady()` + GIS/BIM/3D scene tools | Minimal (`1` hook) | Waits for Cesium / Three.js / async layer readiness before post-action `uiContext` snapshots |

## Quick Start (Vue 3 + Vite)

### 1. Install

```bash
pnpm add @inupedia/spotlight
```

### 2. Enable Vite build-time inference (`vite.config.ts`)

```ts
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import { spotlightVitePlugin } from "@inupedia/spotlight/vite";

const frontendBuildId = process.env.GIT_SHA ?? "local-dev";

export default defineConfig({
  plugins: [
    vue(),
    spotlightVitePlugin({
      projectId: "my-product",
      frontendBuildId,
    }),
  ],
  define: {
    "import.meta.env.VITE_BUILD_SHA": JSON.stringify(frontendBuildId),
  },
});
```

### 3. Bind existing functions centrally with zero business file edits (`spotlight.config.ts`)

```ts
import { defineSpotlightBindings } from "@inupedia/spotlight";
import { queryProjectList, getProjectSummary, archiveProject } from "@/api/project";

export default defineSpotlightBindings({
  queryProjectList: {
    description: "按关键词或状态查询项目列表",
    handler: queryProjectList,
  },
  getProjectSummary: {
    description: "读取项目进度与投资统计概览",
    handler: getProjectSummary,
  },
  archiveProject: {
    description: "归档指定项目",
    handler: archiveProject,
    confirm: true, // Enforces interactive approval + fail-closed server digest check
  },
});
```

### 4. Mount Spotlight (`src/main.ts`)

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
      projectId: "my-product",
      serverUrl: "/spotlight-api",
      frontendBuildId: import.meta.env.VITE_BUILD_SHA,
      router,
      adapters: [elementPlusAdapter()],
    }),
  )
  .mount("#app");
```

### 5. Scan & Audit Integration Cost via CLI

```bash
npx spotlight scan
npx spotlight report --out INTEGRATION_REPORT.md
```

## Architecture & Security Boundaries

<p align="center">
  <img src="./assets/readme/architecture.png" width="100%" alt="Spotlight architecture connecting user intent, the frontend product, typed Client Tools, and Spotlight Runtime">
</p>

1. **Capability Path over Fragile DOM Selectors** — Tools invoke real Store / Service / Router / GIS capabilities with strict JSON Schema validation.
2. **Fail-Closed End-to-End Approvals** — Mutating tools (`confirm: true` / `requiresConfirmation: true`) require explicit user confirmation in the UI and cryptographic `inputDigest` validation on both client and server (`POST /v1/turns/:turnId/approvals`). Any network error, denial, or digest mismatch blocks execution (`0` host calls).
3. **Trusted Manifest Anti-Escalation** — Build-pinned `spotlight-client-manifest.json` metadata prevents runtime `activeTools` payloads from downgrading risk levels or confirmation gates (`enforceTrustedManifest` optionally rejects unpinned dynamic tools).
4. **Per-App `SpotlightScope` Isolation** — Multiple Vue apps or micro-frontends in one page isolate tools, context slices, and ready barriers (`isolateAutoDiscovered: true`).
5. **Resumable Thread / Turn / SSE Lifecycle** — Monotonic SSE sequence IDs (`Last-Event-ID`), SQLite-backed DSH session persistence with automatic idle TTL/LRU eviction and transparent cold resume, and stable user-scoped long-term memory (`getMemorySubjectId`).

## Automated Coding-Agent Integration (`spotlight-integrate`)

Copy [`skills/spotlight-integrate/`](./skills/spotlight-integrate/README.md) into your Coding Agent's skills directory (or run `bash skills/spotlight-integrate/prompt.sh --copy`) and ask:

```text
Use spotlight-integrate. Agentize this app with Spotlight 1.0 following architecture.md and standard.md.
```

## Packages

| Package | Role |
| --- | --- |
| `@inupedia/spotlight` | Unified L0–L3 frontend SDK (`.`, `./vue`, `./vite`, `./node`, `./protocol`, `./style.css`) + `spotlight` CLI (`scan` / `report`) |
| `@inupedia/spotlight-client` | Framework-neutral Client Tool runtime, unified `turnDriver`, Vite AST/TS schema compiler, and Node static scanner |
| `@inupedia/spotlight-vue` | Vue 3.4/3.5 UI shell, `createSpotlight`, `SpotlightScope`, `elementPlusAdapter`, `useSpotlightReady`, and Pinia 2/3 runtime |
| `@inupedia/spotlight-protocol` | Shared v1 Thread / Turn / Item / Approval protocol & schemas |
| `@inupedia/spotlight-server` | Deployable headless DSH Agent runtime (`ghcr.io/inupedia/spotlight-server:<version>`) |
| `@inupedia/spotlight-memory` | Optional standalone memory primitives |

## Versioning & Development

- **Node.js >= 22**, **pnpm >= 9**
- Vue peer compatibility: **Vue `^3.4.0 || ^3.5.0`**, **Pinia `^2.1.0 || ^3.0.0`**, **Vite `^5.0.0 || ^6.0.0 || ^7.0.0`**

```bash
pnpm install
pnpm build
pnpm test:ci
```

---

<p align="center">
  <sub>One intelligent entry point. Real product capabilities underneath.</sub>
</p>
