# Spotlight Integrate (1.0 DSH + L0–L3 Zero-Invasion)

Upgrade an existing frontend into an **Agent-ready Spotlight 1.0 application** with **zero business file modifications by default**.

Core rule: **Host business code remains the single source of truth. Spotlight 1.0 connects user natural language to real Router / Store / Service / GIS capabilities via build-inferred bindings, safe UI adapters, and the headless DSH Server runtime.**

Start with [architecture.md](architecture.md) and [standard.md](standard.md).

## Progressive L0–L3 Integration Model

| Level   | What you wire                                                                | Business files edited | What works immediately                                                                 |
| ------- | ---------------------------------------------------------------------------- | --------------------- | -------------------------------------------------------------------------------------- |
| **L0**  | `app.use(createSpotlight({ serverUrl, projectId, router }))`                 | **0** (`main.ts` only)| Floating Spotlight command shell, knowledge Q&A, dynamic post-login route navigation   |
| **L1**  | `adapters: [elementPlusAdapter()]`                                           | **0**                 | Inspect `<el-table>` / dialogs, switch `<el-tabs>`, fill filter inputs; danger/submit buttons blocked |
| **L2**  | Root `spotlight.config.ts` (`defineSpotlightBindings`) + Resource Providers  | **0**                 | Cross-file TS schema-inferred Store/API queries & actions, dynamic entity search/focus |
| **GATED** | Explicit `confirm: true` on approved write bindings                        | **0**                 | Built-in interactive approval card + fail-closed client/server digest verification     |
| **L3**  | `useSpotlightReady()` + domain GIS/BIM/3D scene bindings                     | Minimal (1 hook)      | Async Cesium/Three.js/BIM layer readiness barrier + post-render `uiContext` feedback   |

## Built-in CLI Scanner, Auto-Generator, Verifier & Git-Diff Cost Report

Before writing integration code, scan and auto-generate safe `L2` bindings:

```bash
npx spotlight scan
npx spotlight generate --out spotlight.generated.ts
npx spotlight verify --base <pre-integration-commit> --zero-business-diff
npx spotlight report --base <pre-integration-commit> --out .spotlight-integrate/INTEGRATION_REPORT.md
```

- `spotlight scan` statically discovers L0 Vue Router routes (including `import.meta.glob`), L1 Element Plus views, L2 read/query store & service candidates, GATED mutating candidates & danger buttons, and L3 GIS/3D modules.
- `spotlight generate` automatically generates `spotlight.generated.ts` for safe L2 Service/Pinia read & UI actions (blocking `GATED` mutations and `auth`/`payment`/`internal` modules by default); developers only maintain exceptions and `confirm: true` promotions in `spotlight.config.ts`.
- `spotlight verify` enforces zero unconfirmed `mutate` tools and optional `--zero-business-diff` against a Git baseline.
- `spotlight report --base <sha>` outputs the 11-point **Integration Cost & Capability Audit Scorecard** backed by authoritative Git Diff line/file stats alongside AST and bundle metrics.

## Minimal 1.0 Host Layout

```text
<app>/
├── vite.config.ts               # spotlightVitePlugin({ projectId, frontendBuildId })
├── spotlight.config.ts          # defineSpotlightBindings({ ... }) — 0 edits to stores/services!
├── src/
│   └── main.ts                  # app.use(createSpotlight({ projectId, serverUrl, router, adapters }))
├── spotlight-project/           # Server project pack (spotlight.project.yml, system-prompt.md)
└── .spotlight-integrate/
    ├── COMPATIBILITY.md
    ├── FRONTEND_OVERVIEW.md
    ├── verified.md
    ├── gold-questions.md
    └── INTEGRATION_REPORT.md
```

Note: `.inupedia/skills/` is **optional** in Spotlight 1.0 (0 files required for standard CRUD, dashboard, and GIS apps).

## Two ways to use this Skill Pack

### A. Install as an Agent Skill

Copy `skills/spotlight-integrate/` to `~/.cursor/skills/spotlight-integrate/`, `<app>/.codex/skills/spotlight-integrate/`, or `<app>/.claude/skills/spotlight-integrate/`, then run:

```text
Use spotlight-integrate. Agentize this app with Spotlight 1.0 following architecture.md and standard.md.
```

### B. Flatten into one LLM prompt

```bash
bash skills/spotlight-integrate/prompt.sh --copy
bash skills/spotlight-integrate/prompt.sh --check
```
