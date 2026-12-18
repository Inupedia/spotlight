# Spotlight 1.0 Host-App Standard

This document defines the canonical package, directory layout, zero-diff binding pattern, environment variables, and verification contract for Spotlight 1.0.

## 1. Compatibility Preflight

Run `npx spotlight scan` (or inspect `package.json`) and record `.spotlight-integrate/COMPATIBILITY.md` along two axes:

- **Core Agentization (`@inupedia/spotlight` / `@inupedia/spotlight-client`)**: `READY` for any modern browser JS/TS app that can reach Spotlight Server `:8787`.
- **Visual UI Shell (`@inupedia/spotlight/vue`)**: `VUE_READY` for Vue `^3.4.0 || ^3.5.0` (with optional Pinia `^2.1.0 || ^3.0.0` and Vite `^5.0.0 || ^6.0.0 || ^7.0.0`). Non-Vue hosts use `createSpotlightAppClient` headlessly (`ADAPTER_REQUIRED` for built-in UI shell).

Verify registry versions before installing:

```bash
npm view @inupedia/spotlight version peerDependencies --json
```

Preserve the host's existing package manager (`pnpm`, `npm`, or `yarn`) and lockfile.

## 2. Install Unified SDK

For Vue 3 + Vite hosts, install the single unified package:

```bash
pnpm add @inupedia/spotlight@<ver>
```

For headless / non-Vue hosts:

```bash
pnpm add @inupedia/spotlight-client@<ver> @inupedia/spotlight-protocol@<ver>
```

## 3. Canonical Zero-Business-Diff Layout

```text
<app>/
├── vite.config.ts                  # spotlightVitePlugin({ projectId, frontendBuildId })
├── spotlight.config.ts             # Centralized L2/GATED bindings (0 edits to src/stores or src/api!)
├── src/
│   └── main.ts                     # app.use(createSpotlight({ ... })) + import "@inupedia/spotlight/style.css"
├── spotlight-project/
│   ├── spotlight.project.yml
│   ├── system-prompt.md
│   ├── ui-prompts.json
│   └── .env.example
└── .spotlight-integrate/
    ├── COMPATIBILITY.md
    ├── FRONTEND_OVERVIEW.md
    ├── verified.md
    ├── gold-questions.md
    └── INTEGRATION_REPORT.md       # Generated via `npx spotlight report` + benchmark results
```

If the host already has an existing Spotlight directory (such as `src/spotlight/` or `src/project/agent/`), extend it in place rather than duplicating entrypoints.

## 4. Wiring Contract

### A. `vite.config.ts`

```ts
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import { spotlightVitePlugin } from "@inupedia/spotlight/vite";

const frontendBuildId = process.env.GIT_SHA ?? "local-dev";

export default defineConfig({
  plugins: [
    vue(),
    spotlightVitePlugin({
      projectId: "your-project-id",
      frontendBuildId,
    }),
  ],
  define: {
    "import.meta.env.VITE_BUILD_SHA": JSON.stringify(frontendBuildId),
  },
});
```

`spotlightVitePlugin` automatically scans root `spotlight.config.ts` (as well as any `@spotlight` JSDoc, `spotlightExpose`, or `useSpotlight` calls in `src/`), resolves imported TypeScript function parameter types across files, adapts object arguments to positional parameters, and emits `dist/spotlight-client-manifest.json`.

### B. `spotlight.config.ts` (Zero Edits to Business Files)

```ts
import { defineSpotlightBindings } from "@inupedia/spotlight";
import { queryProjectList, getProjectSummary, archiveProject } from "@/api/project";

export default defineSpotlightBindings({
  queryProjectList: {
    description: "按关键词或状态查询项目列表",
    handler: queryProjectList,
  },
  getProjectSummary: {
    description: "读取指定项目的进度与投资概览",
    handler: getProjectSummary,
  },
  // Expose GATED mutations ONLY when explicitly approved, always with confirm: true
  archiveProject: {
    description: "归档指定项目",
    handler: archiveProject,
    confirm: true,
  },
});
```

### C. `src/main.ts`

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
    // Enable L1 zero-diff Element Plus inspection/tab-switch/filter-fill when host uses Element Plus:
    adapters: [elementPlusAdapter()],
    getMemorySubjectId: () => authStore.userId || undefined,
  }),
);
app.mount("#app");
```

### D. L3 Async / GIS / BIM Readiness Gate (Optional)

In heavy map/3D components (Cesium, Three.js, Mapbox, async charts), register a readiness predicate so Spotlight waits for layer/camera settlement before snapshotting post-tool `uiContext`:

```ts
import { useSpotlightReady } from "@inupedia/spotlight";

useSpotlightReady(() => mapStore.tilesLoaded && !mapStore.cameraFlying, {
  label: "cesium-scene",
  timeoutMs: 8000,
});
```

## 5. Environment Variables

Frontend (`.env.example` — never put LLM provider secrets in `VITE_*`):

```env
VITE_SPOTLIGHT_PROJECT_ID=your-project-id
VITE_SPOTLIGHT_SERVER_URL=/spotlight-api
VITE_SPOTLIGHT_API_KEY=local-dev-key
```
