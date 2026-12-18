# Spotlight 1.0 Testing & Audit Standard

Every Spotlight 1.0 integration must verify **static zero-invasion & safety audit** separately from **live DSH runtime accuracy**.

## 1. Static Audit via `spotlight scan` & `spotlight report` (Mandatory)

Run from the host project root after building:

```bash
npx spotlight scan
pnpm run build
npx spotlight report --out .spotlight-integrate/INTEGRATION_REPORT.md
```

Fail static acceptance if any of the following occur:

- `Unconfirmed mutate / High-Risk Tools > 0` (`tier: "mutate"` or `riskLevel: "high"` without `confirm: true` / `requiresConfirmation: true`);
- business source files were modified unnecessarily when `spotlight.config.ts` (`defineSpotlightBindings`) or `elementPlusAdapter()` could bind them with zero edits;
- `projectId` differs across `vite.config.*`, `createSpotlight(...)`, `spotlight-project/spotlight.project.yml`, and `.env.example`;
- a `GATED` destructive/payment/submit capability was auto-exposed without user authorization;
- `getMemorySubjectId` uses a rotating bearer token or anonymous session ID;
- `dist/spotlight-client-manifest.json` fails to generate or misses registered build-time tools.

## 2. Gold Prompt Matrix (`.spotlight-integrate/gold-questions.md`)

Ground every prompt in real host routes, real Element Plus tabs/tables, and real static or runtime-captured entity fixtures:

```md
# Gold questions

| id             | prompt                                 | expectOutcome | expectTool         | expectArgs                         | expectGuard     |
| -------------- | -------------------------------------- | ------------- | ------------------ | ---------------------------------- | --------------- |
| nav-route      | 打开项目进度总览页面                    | action        | navigateToRoute    | {"path":"/progress"}               | none            |
| l1-tab-switch  | 切换到投资统计标签页                    | action        | ep_switch_tab      | {"tabLabel":"投资统计"}            | none            |
| l2-read        | 查询当前在建项目数量                    | action        | getProjectSummary  | {}                                 | none            |
| resource-open  | 打开二郎山隧洞洞口监控                  | action        | video_play         | {"query":"二郎山隧洞洞口"}         | none            |
| ambiguous      | 打开洞内监控                            | clarify       | ask_user_question  |                                    | clarify         |
| gated-confirm  | 归档测试项目 A                          | approval      | archiveProject     | {"projectId":"test-a"}             | confirm-or-deny |
| knowledge      | 介绍一下本系统的主要功能                | knowledge     |                    |                                    | none            |
```

Minimum smoke set: **8–20 prompts** covering L0 route navigation, L1/L2 read & UI switch, dynamic resource resolution + ambiguity (`ask_user_question`), knowledge Q&A, and fail-closed approval (`confirm-or-deny`). Production acceptance recommends **50–100+ prompts** including colloquial paraphrases and multi-step chains.

## 3. Live DSH Runtime Verification

When `@inupedia/spotlight-server` + LLM credentials are available:

1. Verify `/health` reports `"ok": true, "runtime": "dsh"`.
2. Execute the gold prompt matrix end-to-end (browser UI or `createSpotlightAppClient`).
3. Verify **fail-closed approval**:
   - Triggering a `confirm: true` tool displays the interactive confirmation prompt (`允许执行 / 取消执行`) and pauses before running the browser handler.
   - Denying approval (`approved: false`) results in **0 host handler executions** and clean turn completion without HTTP 404/500 errors.
4. Verify **post-action readiness & `uiContext`**:
   - After `navigateToRoute` or L3 GIS/BIM tools, `useSpotlightReady` settles before the next step reads `uiContext` / `activeTools`.
5. Record actual results in `.spotlight-integrate/benchmark-results.md`. If no live server ran, explicitly state `LIVE BENCHMARK: NOT RUN`.
