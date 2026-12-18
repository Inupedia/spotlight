# Stage 5 — Wire Spotlight 1.0 SDK, Adapters, Ready Gates & Project Pack

Layout, packages, and snippets: [standard.md](../standard.md) and [templates.md](../templates.md).

## 1. Install Verified 1.0 Package

Use the host's existing package manager and lockfile:

```bash
pnpm add @inupedia/spotlight@<ver>
```

(Or `@inupedia/spotlight-client@<ver> @inupedia/spotlight-protocol@<ver>` for non-Vue headless integrations.)

## 2. Wire Build & Entry (`vite.config.*` + `src/main.ts`)

1. Add `spotlightVitePlugin({ projectId, frontendBuildId })` in `vite.config.*`.
2. Import `./spotlight.config` (or `../spotlight.config`) and `@inupedia/spotlight/style.css` in `src/main.ts`.
3. Register `app.use(createSpotlight({ projectId, serverUrl, apiKey, frontendBuildId, router, adapters }))`:
   - Pass `router` for automatic L0 navigation + dynamic post-login `router.addRoute` sync.
   - Pass `adapters: [elementPlusAdapter()]` when the host uses Element Plus for instant L1 table/dialog inspection, tab switching, and filter filling (while blocking danger/submit buttons).
   - Pass `isolateAutoDiscovered: true` if multiple Vue / Spotlight instances coexist in the same window.
   - Pass `getMemorySubjectId: () => authStore.userId || undefined` using a stable immutable user ID (never an access token).

## 3. Add L3 Async / GIS / BIM Readiness Barriers (`useSpotlightReady`)

If `npx spotlight scan` identified L3 modules (`cesium`, `three`, `mapbox-gl`, async scene loaders), add `useSpotlightReady(() => isSceneReady.value, { label, timeoutMs })` in the scene root so Spotlight awaits layer/camera readiness before capturing post-tool `uiContext`.

## 4. Server Project Pack (`spotlight-project/`)

Create or update `spotlight-project/`:
- `spotlight.project.yml` — matching `projectId`, optional Yuxi knowledge provider config;
- `system-prompt.md` — concise domain role & terminology (no static dumps of dynamic catalogs);
- `ui-prompts.json` — starter quick prompts grounded in verified capabilities;
- `.env.example` — server LLM/knowledge keys (`OPENAI_API_KEY`, `OPENAI_BASE_URL`, `SPOTLIGHT_MODEL`, etc.).

## 5. Build & Verify

Run:
1. Host `typecheck` / `test` / `build` (confirming `dist/spotlight-client-manifest.json` is emitted);
2. `npx spotlight report --out .spotlight-integrate/INTEGRATION_REPORT.md`;
3. Live `/health` (`"runtime": "dsh"`) + gold prompt execution when Spotlight Server is reachable.
