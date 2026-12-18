# Stage 2 — Bind Verified Capabilities (Zero-Business-Diff First)

Input: `verified.md` + `npx spotlight scan` output.
Output: root `spotlight.config.ts` (`defineSpotlightBindings`) and, when needed, dynamic Resource registrations (`useSpotlightResource` / `defineResourceProvider`).

If the host already has an established Spotlight module (e.g. `src/spotlight/` or `src/project/agent/`), extend it in place instead of creating a duplicate entrypoint.

## Binding Hierarchy (Least Invasion First)

1. **L0 Routes**: Do **not** write manual `navigateToX` tools for standard Vue Router pages — `createSpotlight({ router })` automatically exposes `navigateToRoute` and updates it dynamically after post-login `router.addRoute(...)`.
2. **L1 Element Plus UI**: Do **not** write manual tab-switcher or table-reader tools when `elementPlusAdapter()` covers `<el-tabs>`, `<el-table>`, `<el-dialog>` close, and filter inputs out of the box with 0 business edits.
3. **L2 Domain Store / Service Functions**: Import existing exported functions into root `spotlight.config.ts` and bind them via `defineSpotlightBindings`:
   - `spotlightVitePlugin` resolves imported TypeScript parameter types across files at build time and adapts `{ paramA, paramB }` tool input objects to positional function arguments automatically — **0 edits to the business file**.
4. **Dynamic Entity Catalogs**: Use `useSpotlightResource` or `defineResourceProvider` for runtime/large entity lists (cameras, layers, BIM nodes, tickets) so search, aliases, and disambiguation work dynamically without bloating prompts.
5. **Explicit Approved Mutations (`GATED`)**: Never auto-expose `GATED` actions. When the user explicitly authorizes a mutation, bind it with `confirm: true` (`requiresConfirmation: true`) so Spotlight enforces fail-closed interactive approval + `inputDigest` verification.

## Forbidden

- Modifying dozens of business `.vue` / store files when `spotlight.config.ts` + `elementPlusAdapter()` achieves the same capability with 0 business diffs;
- `eval`, arbitrary store method dispatch, or unverified DOM click selectors;
- Exposing any `tier: "mutate"` / destructive action without `confirm: true`.
