# Spotlight 1.0.x Real-Project Integration & Verification Evidence

This document records reproducible integration cost, security, and live DSH runtime verification across real production and benchmark host archetypes.

## 1. Production GIS / BIM / 3D + Element Plus Host (`ydjm-construction-map`)

- **Stack**: Vue 3.5 + Vite 7 + Pinia 3 + Vue Router 4 + Element Plus 2.13 + Cesium 1.141 + Three.js 0.172
- **Scale**: `276` frontend source files (`src/`), `59` heavy Cesium/Three.js engine modules, `74` build-pinned manifest tools + runtime dynamic resource/router/Element Plus tools (`83+` total active/deferred capabilities).
- **Server Runtime**: `@inupedia/spotlight-server@1.0.1` (`@deepseek-ai/dsh` `0.3.0-rc.4` headless runtime + Yuxi knowledge base + Hikari web search + PostgreSQL/SQLite state).

### Integration Cost Scorecard (`spotlight report --base`)

| Dimension | Measured Result | Notes |
| --- | --- | --- |
| Production Business Views/Stores Modified (1.0.0 → 1.0.1 upgrade) | **0 files (`+0 / -0` LOC)** | Only `src/service/spotlight.ts` + `package.json` touched |
| Server-Pinned Trusted Manifest (`trustedManifestFile`) | **Enabled (`74` pinned tools)** | Client manifests cannot downgrade risk/approval or inject unpinned tools |
| Manual `defineTool` Wrappers | **0** | 100% declarative bindings, JSDoc/TS inference, and Resource Providers |
| Manual `.inupedia/skills` Files | **0** | Native DSH `search_tools` + `ask_user_question` routing |
| Unconfirmed `mutate` / High-Risk Tools | **0** | Fail-closed approvals (`SPOTLIGHT_ENFORCE_SERVER_APPROVALS` defaults to `true` in CLI) |
| L1 Element Plus Adapter | **Enabled (App-Root Scoped)** | Scoped to `app._container`; duplicate labels trigger `ambiguous: true` disambiguation |
| L3 Async GIS Readiness Barrier | **`cesium-gis-scene` (`6000ms`)** | Waits for `cesiumObject` + `geojsonObject` settlement; exposes `_readiness` on timeout |
| Spotlight Production Bundle Overhead | **100.4 KB gzipped** | Isolated lazy-loaded chunks |

### Live End-to-End Verification Matrix

1. **Dual-Server Parity (`local` `10.20.148.209:8787` & `tencent_gpu` `spotlight.ai.swhisxy.cn`)**:
   - `/health` & `/ready`: `"version": "1.0.1", "runtime": "dsh"`.
   - Unapproved `POST /v1/turns/:turnId/tool-results` on `confirm: true` tools rejected with HTTP `403 TOOL_APPROVAL_REQUIRED` under default Docker CLI configuration (no extra env required).
   - Missing or mismatched `inputDigest` on `POST /v1/turns/:turnId/approvals` rejected with HTTP `409 APPROVAL_INPUT_DIGEST_MISMATCH`; incomplete server receipts (`{ ok: true }` without `status: "approved"` + matching `inputDigest`) rejected client-side with `0` executions.
2. **Production Browser UI Verification**:
   - Natural-language GIS layer commands (e.g. `显示全部生态敏感区`), colloquial paraphrases, dynamic sub-scene tool unlocking (`Luding` 3D / `Three.js` tunnel roam), and ambiguous camera selection (`ask_user_question` interactive card) verified end-to-end in real Chromium sessions.

---

## 2. Reproducible Multi-Archetype CI Validation Suite

In addition to live production deployment, every CI run executes automated multi-archetype acceptance suites:

- **Vue 3 + Element Plus + Pinia + API Service CRUD Archetype** (`packages/spotlight-client/tests/acceptance10Client.test.ts`):
  - Initializes a real Git baseline commit, runs `spotlight generate` (`generateProjectBindings`) to auto-generate `spotlight.generated.ts` (verifying `auth`/`payment` exclusion and `GATED` write blocking), compiles cross-file TS schemas via `transformSpotlightClientTools`, verifies `0` modified business files via `spotlight verify --base HEAD --zero-business-diff`, and proves Git-baseline diff catches refactored business `.vue` files that have zero `@inupedia/spotlight` imports.
- **Multi-Instance Micro-Frontend & Duplicate Element Plus Disambiguation** (`packages/spotlight-vue/tests/acceptance10Vue.test.ts`):
  - Mounts concurrent Vue instances on one page, verifying `elementPlusAdapter()` defaults to each app's `app._container` with zero cross-app DOM leakage and disambiguates duplicate same-name tabs/filters via `{ ambiguous: true, candidates }` + `index`.
- **Slow Async GIS Scene Readiness & `requiresReady` Tool Gating** (`packages/spotlight-vue/tests/acceptance10Vue.test.ts`):
  - Verifies `waitForReady()` timeout returns `{ ready: false, status: "not_ready", timedOut }`, injects `_readiness` into `uiContext`, and withholds `requiresReady`-gated GIS tools while keeping independent UI tools active.
