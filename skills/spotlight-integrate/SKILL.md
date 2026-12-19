---
name: spotlight-integrate
description: Agentizes an existing Vue, React, or Vanilla JS frontend with Inupedia Spotlight 1.2 (framework-agnostic /core, on-demand UI, reviewed build-time discovery, precompiled zero-YAML skills, and multi-project DSH runtime). Supports three explicit modes and defaults to Quick mode ("帮我接入 Spotlight"): `spotlight init --dry-run/--apply`, <=15 handwritten lines, 0 business source edits, 0 committed generated files. Use Extend mode for reviewed business bindings (`spotlight generate --review`), resources, gated writes, `requiresReady`/`effects.waitFor` barriers, or voice/avatar plugins; use Audit mode for full Stage 0-6 enterprise capability audits and strict verification.
---

# Spotlight Integrate (1.2 Multi-Framework & Reviewed Discovery Edition)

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

### Step 1. Install & Preview with CLI
Pin `@inupedia/spotlight` to the latest `1.2.x` release and preview minimal patches:
```bash
pnpm add @inupedia/spotlight
pnpm exec spotlight init --dry-run
pnpm exec spotlight init --apply
```
*(Vue, React, Pinia, and Vite are all optional peers; Vanilla JS projects install zero framework peers.)*

### Step 2. Verify `vite.config.ts` uses `spotlight({ discovery: "reviewed" })`
```ts
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import spotlight from "@inupedia/spotlight/vite";

export default defineConfig({
  plugins: [vue(), spotlight({ discovery: "reviewed" })],
});
```
`spotlight({ discovery: "reviewed" })` keeps unreviewed business functions out of the runtime catalog, excludes sensitive env/credential readers (`getEnv`, `getAccessToken`) across all modes, precompiles `.spotlight/skills` & `.inupedia/skills` into zero-YAML `virtual:spotlight/skills`, and preserves lazy route/GIS/BIM code-splitting.

### Step 3. Mount with `activation: "on-demand"`
- **Vue**: `app.use(createSpotlight({ activation: "on-demand" }))` from `@inupedia/spotlight/vue`
- **React**: `<SpotlightProvider activation="on-demand"><App /></SpotlightProvider>` from `@inupedia/spotlight/react`
- **Vanilla JS**: `mountSpotlight({ root, projectId, serverUrl: "/spotlight-api", activation: "on-demand" })` from `@inupedia/spotlight/vanilla`

### Step 4. Verify & Audit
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
