# Spotlight 1.0 Agentization Architecture

Spotlight 1.0 pairs a **progressive L0–L3 frontend capability SDK (`@inupedia/spotlight`)** with a **headless DSH Agent Server (`@inupedia/spotlight-server`)**. It is neither fragile pixel/DOM click automation nor a second duplicated business layer.

## Runtime Dataflow

```text
User Natural Language
  -> @inupedia/spotlight unified turnDriver (initialize / thread / turn / SSE)
  -> @inupedia/spotlight-server (Headless DSH Agent Runtime + SQLite session persistence)
       ├─ search_tools (on-demand deferred tool schema discovery)
       ├─ ask_user_question (interactive disambiguation card)
       ├─ search_project_knowledge / recall_user_memory
       └─ Host Action Coordinator (trusted manifest + fail-closed digest approval)
  -> Browser SpotlightScope (per-app isolated registry + dynamic route/component tools)
       ├─ Interactive Approval Card (required when confirm: true / requiresConfirmation: true)
       ├─ Verified Host Capability (Router / Pinia Store / Service / Element Plus L1 / GIS L3)
       └─ waitForSpotlightReady() (Vue nextTick + router settled + async GIS/BIM barrier)
  -> Refreshed uiContext + activeTools returned to DSH Agent
```

## Capability Classification (L0–L3 + GATED + REJECT)

Every discovered host capability belongs to one explicit class:

| Class       | Meaning                                                                                 | Default 1.0 Integration Action                                                    |
| ----------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `L0`        | Vue Router static & post-login dynamic routes (`router.addRoute`)                       | Auto-wired via `createSpotlight({ router })` (`navigateToRoute`)                  |
| `L1`        | Safe Element Plus UI state (`el-tabs`, `el-table` read, `el-dialog` close, filters)     | Auto-wired via `elementPlusAdapter()` with 0 business file edits                  |
| `L2` (`DIRECT`) | Exported Store/Service read, query, filter, focus, or safe reversible UI actions    | Bind centrally in `spotlight.config.ts` via `defineSpotlightBindings` (0 business diff) |
| `L3`        | Heavy Canvas / GIS / BIM / 3D engines (`cesium`, `three`, `mapbox-gl`, etc.)            | Expose domain actions + register `useSpotlightReady()` async render barrier       |
| `REFACTOR`  | Real user-facing behavior trapped inside a component closure                            | Extract behavior-preserving helper only when full integration/refactor requested  |
| `GATED`     | Delete, submit, approve/reject, pay, transfer, reset, or external irreversible writes   | **Default-deny**; expose only when approved by user, always with `confirm: true`  |
| `REJECT`    | Invented features, `eval`/arbitrary method invokers, or internal render loop helpers    | Never expose                                                                      |

## Four Security & Isolation Invariants

1. **Fail-Closed End-to-End Approvals**:
   - Any `tier: "mutate"` / `confirm: true` (`requiresConfirmation: true`) tool pauses execution and displays Spotlight's approval prompt.
   - The client submits `POST /v1/turns/:turnId/approvals` with `{ approved, inputDigest }`. If the request fails (`4xx/5xx`/network), is denied, or mismatches `inputDigest`, the browser **never executes the handler** (`0` executions).
   - On the server, `enforceServerApprovals` (default `true`) rejects any unapproved `POST /tool-results` with `403 TOOL_APPROVAL_REQUIRED`, and approval reading time uses a dedicated approval timeout instead of burning the 30s tool execution watchdog.
2. **Trusted Manifest Anti-Escalation**:
   - `spotlightVitePlugin` emits `spotlight-client-manifest.json` at build time.
   - `resolveTrustedActiveTools` guarantees runtime `activeTools` payloads cannot downgrade `tier`, `sideEffect`, `riskLevel`, `requiresConfirmation`, or `inputSchema` of any manifest-pinned tool. Setting `enforceTrustedManifest: true` on the server additionally blocks any unpinned dynamic tool (`403 UNTRUSTED_DYNAMIC_TOOL`).
3. **Per-Instance `SpotlightScope` Isolation**:
   - Every `createSpotlight()` instance creates its own `SpotlightScope` (provided via Vue DI `SPOTLIGHT_SCOPE_KEY`). With `isolateAutoDiscovered: true`, micro-frontends or side-by-side Vue apps achieve zero cross-window tool/context leakage.
4. **Headless Server Boundary**:
   - `@inupedia/spotlight-server` runs DSH strictly headlessly — zero shell, filesystem, terminal, or server-side browser plugins.

## Resource Providers vs Skills in 1.0

- **Resource Providers (`useSpotlightResource` / `defineResourceProvider`)**: Own dynamic entity sets (cameras, layers, assets, work orders), aliases, online status, and ambiguity resolution. Never dump entity catalogs into prompts.
- **Optional Domain Skills (`.inupedia/skills/**/SKILL.md`)**: No longer required for routing or knowledge Q&A (`skill.knowledge` is obsolete in 1.0). Add a domain skill only when a complex multi-tool SOP requires domain-specific step ordering rules.
