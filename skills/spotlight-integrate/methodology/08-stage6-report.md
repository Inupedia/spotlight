# Stage 6 — 11-Metric Integration Cost & Acceptance Report

First generate the automated 11-metric scorecard:

```bash
npx spotlight report --out .spotlight-integrate/INTEGRATION_REPORT.md
```

Then append the runtime verification & benchmark sections to `.spotlight-integrate/INTEGRATION_REPORT.md`:

1. **11-Point Integration Cost Scorecard** (from `spotlight report`: modified business source files count, Spotlight config files & LOC, manual `defineTool` wrappers, manual `SKILL.md` count, registered manifest tools by tier, unconfirmed `mutate` audit = `0`, L0 routes, L1 Element Plus views, L2 bound vs candidate reads, GATED blocked candidates, L3 modules + `useSpotlightReady` count + gzipped Spotlight bundle size).
2. **Compatibility & Environment** (`Core` status, `UI Shell` status, `@inupedia/spotlight` version, Server version/image).
3. **Fail-Closed Safety Audit** (confirming all `mutate` tools require approval, `GATED` actions remain blocked unless explicitly approved, and client/server digest checks are active).
4. **Live DSH Benchmark Summary** (`RUN` with exact pass counts across L0/L1/L2/L3/disambiguation/approval/knowledge, or `NOT RUN` with exact blocker).
5. **Runbook & Leftovers** (env keys, boot commands, intentional `GATED` / `REFACTOR` leftovers).

Summarize both the **Zero-Invasion Cost Scorecard** and **Live Capability Readiness** clearly in your final handoff to the user.
