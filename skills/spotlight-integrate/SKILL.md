---
name: spotlight-integrate
description: Agentizes an existing frontend with Inupedia Spotlight 1.1 (Lite zero-config SDK + Vite virtual lazy catalog + DSH headless runtime). Supports three explicit modes and defaults to Quick mode ("帮我接入 Spotlight"): 4 steps, <=15 handwritten lines, 0 business source edits, 0 mandatory config files, and 0 committed generated files. Use Extend mode for targeted domain scenarios (resources, gated writes, GIS/BIM ready barriers, voice/avatar plugins) and Audit mode for full Stage 0-6 enterprise capability audits and INTEGRATION_REPORT.md scorecards.
---

# Spotlight Integrate (1.1 Zero-Config Lightweight Edition)

Turn **this** host app into an Agent-ready **Spotlight** frontend with **0 business source edits** and **0 committed generated files**.
The host application remains the single source of truth for Router, Store, Service, GIS/BIM/3D engines, and permissions.

## Choose the Right Integration Mode (Default: `Quick`)

| Mode | Typical User Prompt | What to Execute | Target Footprint |
| --- | --- | --- | --- |
| **`Quick` (Default)** | `"帮我接入 Spotlight"` / `"Install Spotlight"` | Minimal 4-step install, Vite virtual lazy catalog, `lite` UI, `spotlight verify` | **0** business edits, **0** config files, **0** generated files, **<= 15 LOC** |
| **`Extend`** | `"让 Spotlight 支持水库监控/视频/归档"` | Targeted `spotlight.config.ts` overrides, `useSpotlightResource`, `confirm: true` gated writes, `useSpotlightReady` L3 barriers, or `voicePlugin()` / `avatarPlugin()` | **0** business edits (or `1` `useSpotlightReady` hook for GIS/3D) |
| **`Audit`** | `"全面分析并智能化改造该项目"` | Full Stage 0–6 scan, domain verification, gold pressure tests, and `npx spotlight report --base <git-ref>` scorecard | Authoritative Git-diff + 11-metric `INTEGRATION_REPORT.md` |

> **Hard default:** Unless the user explicitly asks for a domain extension (`Extend`) or a full enterprise transformation/audit (`Audit`), **always execute `Quick` mode and stop cleanly once verified**. Do **not** create `.spotlight-integrate/candidates/*`, `FRONTEND_OVERVIEW.md`, `spotlight.generated.ts`, or `spotlight.config.ts` during `Quick` mode.

---

## Mode 1: `Quick` Integration (Default — 4 Steps)

### Step 1. Install the unified SDK
Pin `@inupedia/spotlight` to the latest `1.1.x` release:
```bash
pnpm add @inupedia/spotlight
```
*(Only `vue: ^3.4.0 || ^3.5.0` is required; `pinia`, `md-editor-v3`, `pixi.js`, and `@inspira-ui/plugins` are all optional.)*

### Step 2. Add `spotlight()` to `vite.config.ts`
```ts
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import spotlight from "@inupedia/spotlight/vite";

export default defineConfig({
  plugins: [vue(), spotlight()],
});
```
`spotlight()` automatically:
- derives `projectId` from `package.json#name` and `frontendBuildId` from `VITE_BUILD_SHA` / mode;
- builds `virtual:spotlight/catalog` in memory with **HMR** and **5-tier AST side-effect risk filtering** (auto-exposing only `safe_navigation` and `safe_readonly` L2 Store/Service capabilities while holding `uncertain` and blocking `explicit_write` / `high_risk`);
- wraps every discovered tool handler in **lazy dynamic `() => import(...)`** so host route/GIS/BIM code-splitting is 100% preserved;
- injects `virtual:spotlight/catalog` automatically into the module calling `createSpotlight(...)` and emits `dist/spotlight-client-manifest.json` on production builds.

### Step 3. Mount `createSpotlight({ router })` in `src/main.ts`
```ts
import { createSpotlight } from "@inupedia/spotlight/vue";
import "@inupedia/spotlight/style.css";

app.use(createSpotlight({ router }));
```
`createSpotlight({ router })` defaults to **`mode: "lite"`** (`<= 50 KB gzip`, `<= 30 ms` main-thread init, `0` boot network calls, `0` voice/Live2D/QR overhead), auto-detects or creates Pinia, auto-wires `L0` dynamic router navigation, and auto-attaches `L1` `elementPlusAdapter` (tabs, dialogs, filters, tables, and safe non-gated table row actions via `ep_table_row_action`).

### Step 4. Verify zero-business-diff & build
```bash
npx spotlight verify --zero-business-diff
```

---

## Mode 2: `Extend` (Targeted Scenario Expansion)

When the user asks to unlock specific domain capabilities beyond automatic `L0` + `L1` + safe `L2`:
1. **Promote or refine L2 / GATED bindings centrally** in optional `spotlight.config.ts` (`defineSpotlightBindings`). Every mutating or `GATED` action **must** set `confirm: true` (`requiresConfirmation: true`) for fail-closed client + server `inputDigest` approval.
2. **Expose large dynamic entity sets** (cameras, BIM components, stations, tickets) via `useSpotlightResource` / `defineResourceProvider`.
3. **Gate async GIS / BIM / 3D engines (`L3`)** with `useSpotlightReady(() => sceneReady.value)` and `{ requiresReady: "scene-label" }` so tools wait for engine readiness and degrade gracefully on timeout.
4. **Opt into Voice or Digital-Human Avatar (`mode: "full"`)** only when requested:
   ```ts
   import { createSpotlight, voicePlugin, avatarPlugin } from "@inupedia/spotlight/vue";

   app.use(createSpotlight({
     router,
     plugins: [voicePlugin(), avatarPlugin()],
   }));
   ```

---

## Mode 3: `Audit` (Full Enterprise Stage 0–6 Pipeline)

Only when the user requests a comprehensive project audit, benchmark suite, or full transformation report, read and follow:
1. [architecture.md](architecture.md), [standard.md](standard.md), [testing.md](testing.md)
2. Stages 0–6 in [methodology/](methodology/) (`01-stage0-overview.md` through `08-stage6-report.md`)
3. Produce `.spotlight-integrate/INTEGRATION_REPORT.md` via `npx spotlight report --base <git-ref> --out .spotlight-integrate/INTEGRATION_REPORT.md`.

---

## Hard Safety & Engineering Rules (All Modes)

1. **Zero-business-diff first.** Never scatter Agent wrapper code across `src/views/**` or `src/components/**`.
2. **Preserve host lazy-loading.** Tool descriptors load at startup/search time; tool implementations load on first execution (`await import(...)`). Never eagerly import lazy GIS/BIM/player modules into the entry chunk.
3. **5-tier risk classification is fail-closed.** Never assume a `get*` prefix means read-only — AST body side effects (`DELETE`/`PUT`/`PATCH`, non-query `POST`, storage writes) override naming. `UNCERTAIN` functions stay unexposed until reviewed; `GATED` writes require `confirm: true`.
4. **No mandatory `.inupedia/skills` or `spotlight.generated.ts`.** DSH discovers tools natively via `search_tools` and disambiguates via `ask_user_question`. Keep `npx spotlight generate` strictly for optional offline inspection or non-Vite builds.
5. **Multi-instance & memory hygiene.** Pass `isolateAutoDiscovered: true` in multi-app hosts, and use an immutable authenticated user ID for `getMemorySubjectId`.
