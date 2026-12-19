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

**Spotlight 1.2** turns existing **Vue, React, and Vanilla JS** applications into Agent-ready products **without rebuilding your UI or scattering Agent wrappers across business files**. It combines:

- **Framework-Agnostic Core + Multi-Framework SDK (`@inupedia/spotlight`)** — pure `/core` runtime (zero Vue/React/DOM/Node/YAML), dedicated `/vue`, `/react`, `/vanilla`, `/ui`, `/plugins/voice`, `/plugins/avatar`, `/vite`, `/node`, and `/protocol` subpaths, `activation: "on-demand"` zero-boot UI, reviewed build-time discovery (`spotlight({ discovery: "reviewed" })`), build-time YAML-free `virtual:spotlight/skills`, and safe L1 Element Plus / Ant Design / Semantic HTML adapters.
- **Multi-Project Headless DSH Runtime & Admin Console (`@inupedia/spotlight-server`)** — powered by `@deepseek-ai/dsh`, supporting both single-project (`/v1/*`) and isolated multi-project (`/projects/:projectId/v1/*`) deployments, `/admin` standalone management UI & `/admin/v1/projects` RBAC/revision/rollback API, bounded declarative workflows, `activeToolRefs` delta synchronization, trusted manifest anti-escalation, and fail-closed end-to-end tool approvals.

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

## Quick Start (Spotlight 1.2 · `reviewed` Discovery · `on-demand` UI)

### 1. Install & Initialize

```bash
pnpm add @inupedia/spotlight
pnpm exec spotlight init --dry-run
pnpm exec spotlight init --apply
```

### 2. Add the Vite plugin (`vite.config.ts`)

```ts
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import spotlight from "@inupedia/spotlight/vite";

export default defineConfig({
  plugins: [vue(), spotlight({ discovery: "reviewed" })],
});
```

`spotlight({ discovery: "reviewed" })` automatically derives `projectId`, precompiles `.spotlight/skills` & `.inupedia/skills` into zero-YAML `virtual:spotlight/skills`, separates descriptors from lazy dynamic `() => import(...)` handlers, excludes sensitive env/credential getters (`getEnv`, `getAccessToken`) across all modes, and emits `dist/spotlight-client-manifest.json` on production builds.

### 3. Mount in Vue, React, or Vanilla JS

**Vue (`src/main.ts`):**
```ts
import { createSpotlight } from "@inupedia/spotlight/vue";
app.use(createSpotlight({ activation: "on-demand" }));
```

**React (`src/App.tsx`):**
```tsx
import { SpotlightProvider } from "@inupedia/spotlight/react";
<SpotlightProvider activation="on-demand"><App /></SpotlightProvider>
```

**Vanilla JS (no framework or Vite required):**
```ts
import { mountSpotlight } from "@inupedia/spotlight/vanilla";
const spotlight = mountSpotlight({
  root: document.getElementById("app"),
  projectId: "inventory",
  serverUrl: "/spotlight-api",
  activation: "on-demand",
});
```

Done — **0 business files modified, 0 mandatory config files, 0 committed generated files**.

- **Three UI footprint modes**:
  - `mode: "lite"` *(default)* — Raycast-style command bar (`Cmd/Ctrl + K`), streaming GFM answers, tool progress, `ask_user_question`, and fail-closed approval cards (**`<= 50 KB gzip`**, zero voice/Live2D/QR/editor dependencies).
  - `mode: "full"` *(or `plugins: [voicePlugin(), avatarPlugin()]`)* — adds push-to-talk STT/TTS, phone QR microphone pairing, and Spine/Live2D digital human.
  - `mode: "headless"` — pure capability registry, context, router sync, and protocol client for custom UIs.
- **Optional centralized overrides (`spotlight.config.ts`)**: When you want custom descriptions or want to authorize a `GATED` write action behind fail-closed `confirm: true` approval, add a single root `spotlight.config.ts` using `defineSpotlightBindings({ ... })`.

## SDK Performance & Ergonomics Budget (CI-Enforced)

| Metric | Budget Target |
| --- | --- |
| Business source files modified (standard project) | **0** |
| Handwritten integration LOC (`Quick` mode) | **<= 15 lines** |
| Mandatory config files (`spotlight.config.ts`) | **0** |
| Committed generated files (`spotlight.generated.ts`) | **0** |
| `Lite` mode Spotlight JS footprint | **<= 50 KB gzip** |
| Main-thread `app.use(createSpotlight())` overhead | **<= 30 ms** |
| Uninvoked LLM / Voice network requests at boot | **0** |
| Premature eager loading of lazy GIS / BIM modules | **0** |

### 4. Verify & Audit Integration Cost via CLI

```bash
npx spotlight verify --zero-business-diff
npx spotlight report --base <git-ref> --out INTEGRATION_REPORT.md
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
| `@inupedia/spotlight` | Unified multi-framework SDK (`.`, `./core`, `./vue`, `./react`, `./vanilla`, `./ui`, `./plugins/voice`, `./plugins/avatar`, `./vite`, `./node`, `./protocol`, `./style.css`) + `spotlight` CLI (`init` / `scan` / `generate --review` / `verify` / `report` / `project`) |
| `@inupedia/spotlight-client` | Shared framework-free Core Scope & Executor (`/core`), Shadow-DOM UI (`/ui`), HTML/AntD Adapters (`/adapters`), Vite AST/Skill compiler (`/vite`), and Node scanner/CLI (`/node`) |
| `@inupedia/spotlight-vue` | Vue 3.4/3.5 adapter (`createSpotlight`, `useSpotlight`, `useSpotlightReady`, `useSpotlightResource`, `elementPlusAdapter`, on-demand shell) |
| `@inupedia/spotlight-protocol` | Shared v1 Thread / Turn / Item / Approval / `activeToolRefs` Delta / Workflow / Admin API protocol & schemas |
| `@inupedia/spotlight-server` | Single- & multi-project headless DSH runtime, bounded workflow engine, RBAC Admin API & `/admin` console (`ghcr.io/inupedia/spotlight-server:<version>`) |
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
