---
name: spotlight-integrate
description: Agentizes an existing frontend with Inupedia Spotlight 1.0 (DSH headless runtime + L0-L3 zero-invasion SDK) by running `spotlight scan`, enabling L0 dynamic router navigation and L1 safe UI adapters, binding L2 domain capabilities centrally in `spotlight.config.ts` (`defineSpotlightBindings`) with zero business file edits by default, registering dynamic catalogs as resources, gating high-risk mutations behind fail-closed `confirm: true` interactive approvals, adding `useSpotlightReady` barriers for GIS/BIM/async engines, and generating the 11-metric `INTEGRATION_REPORT.md` via `spotlight report`. Use when asked to integrate Spotlight, install Spotlight 1.0, expose host capabilities to Spotlight, or agentize an existing frontend.
---

# Spotlight Integrate (1.0 Zero-Invasion Edition)

Turn **this** host app into an Agent-ready **Spotlight 1.0** frontend with **minimum invasion (0 business source edits by default)**.
The host application owns Router, Store, Service, GIS/BIM/3D engines, and permissions; `@inupedia/spotlight` binds verified capabilities at L0–L3, and `@inupedia/spotlight-server` runs the headless DSH Agent runtime (`search_tools`, `ask_user_question`, knowledge/memory tools, and fail-closed host approvals).

Do not copy another product's domains or invent capabilities that do not exist in the host.

## Read first (mandatory)

1. [architecture.md](architecture.md) — Spotlight 1.0 DSH boundary, L0–L3 + GATED capability hierarchy, fail-closed safety, quality metrics
2. [standard.md](standard.md) — compatibility, unified `@inupedia/spotlight` package, zero-diff `spotlight.config.ts` layout, env, boot
3. [testing.md](testing.md) — `spotlight scan` / `spotlight report`, gold tests, approval/disambiguation checks, live DSH verification
4. Then the pipeline files below

Pin `@inupedia/spotlight` (or `@inupedia/spotlight-*` if using split packages) to the exact verified **1.0.x** registry version. Verify peer dependencies (`vue: ^3.4.0 || ^3.5.0`, `pinia: ^2.1.0 || ^3.0.0`, `vite: ^5.0.0 || ^6.0.0 || ^7.0.0`) before modifying lockfiles.

## Pipeline (strict order)

Resume from `.spotlight-integrate/PIPELINE_STATE.md` if present. Template: [methodology/00-pipeline-state.md](methodology/00-pipeline-state.md).

| Stage | Spec                                                                             | Output                                                                                          |
| ----- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 0     | [methodology/01-stage0-overview.md](methodology/01-stage0-overview.md)           | `FRONTEND_OVERVIEW.md`, `COMPATIBILITY.md`, `npx spotlight scan --json`                         |
| 1     | [methodology/02-stage1-extract.md](methodology/02-stage1-extract.md)             | `candidates/*` (L0 routes, L1 safe UI, L2 reads/actions, GATED writes, L3 GIS/3D)               |
| 1.5   | [methodology/03-stage1.5-verify.md](methodology/03-stage1.5-verify.md)           | `verified.md`, `leftovers.md`, `rejected/`                                                      |
| 2     | [methodology/04-stage2-tools.md](methodology/04-stage2-tools.md)                 | centralized `spotlight.config.ts` (`defineSpotlightBindings`) + optional resources              |
| 3     | [methodology/05-stage3-skills.md](methodology/05-stage3-skills.md)               | tool/resource semantic review + optional `.inupedia/skills/**/SKILL.md` only for multi-step SOP |
| 4     | [methodology/06-stage4-pressure-test.md](methodology/06-stage4-pressure-test.md) | `gold-questions.md`, benchmark plan/results                                                     |
| 5     | [methodology/07-stage5-wire.md](methodology/07-stage5-wire.md)                   | `vite.config.*`, `main.ts` (`createSpotlight`), optional `useSpotlightReady`, `spotlight-project/` |
| 6     | [methodology/08-stage6-report.md](methodology/08-stage6-report.md)               | `npx spotlight report` + `.spotlight-integrate/INTEGRATION_REPORT.md`                           |

Extractors: [extractors/](extractors/). File snippets: [templates.md](templates.md). Shape-only example: [examples.md](examples.md). Human install + paste-to-LLM: [README.md](README.md) / [prompt.sh](prompt.sh).

## Spotlight 1.0 runtime contract

The browser SDK drives the full 1.0 lifecycle automatically (`turnDriver.ts`):

1. initialize capabilities & dynamic scope (`POST /v1/initialize`);
2. create or reuse a session/thread (`POST /v1/threads`);
3. start a turn with current `uiContext` and scoped `activeTools` (`POST /v1/threads/:threadId/turns`);
4. consume ordered SSE events (`GET /v1/turns/:turnId/events`), handle `ask_user_question` cards, and enforce **fail-closed** `confirm: true` approvals via `POST /v1/turns/:turnId/approvals` (`inputDigest` verified on both client and server before any host handler runs);
5. execute approved host tools, await `waitForSpotlightReady()` barriers (router/DOM/async GIS/BIM), and post `POST /v1/turns/:turnId/tool-results` with refreshed `uiContext` and `activeTools`.

Never hand-roll SSE loops, local NL regex routers, or custom approval bypasses in host code.

## Hard rules

1. **Zero-business-diff first.** Prefer `createSpotlight({ router, adapters })` + centralized `spotlight.config.ts` (`defineSpotlightBindings`) importing existing store/API/service functions. Edit business `.vue`/`.ts` files **only** when adding an L3 `useSpotlightReady` barrier or behavior-preserving `REFACTOR` explicitly requested by the user.
2. **Host is the source of truth.** Bindings call existing Store / Service / Router / GIS capabilities without duplicating business logic.
3. **No invented behavior.** Never fabricate endpoints, mock databases, or fake UI capabilities.
4. **No mandatory `.inupedia/skills` boilerplate.** Spotlight 1.0 DSH natively discovers deferred tools via `search_tools` and disambiguates via `ask_user_question`. Do **not** generate `skill.knowledge` or one-skill-per-tool boilerplate; author a `SKILL.md` only when a multi-step domain SOP cannot be expressed by tool descriptions alone.
5. **Gated actions default-deny & fail-closed.** Delete, pay, transfer, submit, audit/approve, reset, or irreversible external mutations are never auto-exposed. When explicitly requested by the user, bind them with `confirm: true` (`requiresConfirmation: true`) so both client UI approval and server `enforceServerApprovals` + `enforceTrustedManifest` guard execution.
6. **Trusted manifest anti-escalation.** Build-time `spotlight-client-manifest.json` pins tool `tier`, `riskLevel`, `requiresConfirmation`, and `inputSchema`. Runtime `activeTools` must never Attempt to downgrade pinned safety metadata.
7. **Dynamic catalogs are Resources.** Cameras, BIM components, tickets, users, or large entity sets use `useSpotlightResource` / `defineResourceProvider` so search, aliases, status, and disambiguation stay out of LLM prompts.
8. **Async / GIS / BIM scenes use `useSpotlightReady`.** Whenever navigation or a tool triggers async map layers, 3D tiles, or lazy data loads, register a readiness predicate via `useSpotlightReady(() => isLoaded.value)` so post-tool `uiContext` snapshots reflect the settled state.
9. **Multi-instance isolation.** Micro-frontends or embedded multi-app pages pass `isolateAutoDiscovered: true` (per-app `SpotlightScope`) so tools and context never leak across instances.
10. **Memory identity is stable.** Pass an immutable authenticated user ID to `getMemorySubjectId`, never a rotating bearer token or anonymous session ID.
11. **Quantify integration cost.** Every integration must run `npx spotlight report` and include the 11-metric Integration Cost Scorecard in `INTEGRATION_REPORT.md`.
12. **Do not claim runtime accuracy without a live DSH Server run.** Static checks and `spotlight report` prove structural and zero-invasion quality, not live LLM routing accuracy.
