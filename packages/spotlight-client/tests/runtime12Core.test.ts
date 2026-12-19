import { describe, expect, it, vi } from "vitest";
import {
  computeActiveToolDelta,
  createCollectionResourceProvider,
  createSpotlightScope,
  defineSpotlightBindings,
  defineTool,
  executeScopedSpotlightTool,
  resetAllSpotlightScopesForTests,
  waitForCondition,
} from "../src/core.js";

describe("Spotlight 1.2 Shared Core Runtime (T04 / T05 / T06)", () => {
  it("isolates dual apps with same-named tools and prevents old disposer from deleting new registration (T04)", () => {
    resetAllSpotlightScopesForTests();
    const scopeA = createSpotlightScope({ id: "app-a", includeGlobalAutoDiscovered: false });
    const scopeB = createSpotlightScope({ id: "app-b", includeGlobalAutoDiscovered: false });

    const callsA: string[] = [];
    const callsB: string[] = [];

    const disposeOldA = scopeA.registerActionGroup({
      openTicket: {
        description: "Open ticket in A v1",
        params: { id: { type: "string", required: true } },
        handler: ({ id }: { id: string }) => {
          callsA.push(`v1:${id}`);
          return { app: "A", ver: 1, id };
        },
      },
    });
    const disposeNewA = scopeA.registerActionGroup({
      openTicket: {
        description: "Open ticket in A v2",
        params: { id: { type: "string", required: true } },
        handler: ({ id }: { id: string }) => {
          callsA.push(`v2:${id}`);
          return { app: "A", ver: 2, id };
        },
      },
    });
    const disposeB = scopeB.registerActionGroup({
      openTicket: {
        description: "Open ticket in B",
        params: { id: { type: "string", required: true } },
        handler: ({ id }: { id: string }) => {
          callsB.push(`B:${id}`);
          return { app: "B", id };
        },
      },
    });

    // Uninstalling old registration in A must NOT remove the newer v2 registration
    disposeOldA();
    expect(scopeA.collectActiveToolDescriptors([]).map((d) => d.description)).toEqual([
      "Open ticket in A v2",
    ]);
    expect(scopeB.collectActiveToolDescriptors([]).map((d) => d.description)).toEqual([
      "Open ticket in B",
    ]);

    disposeNewA();
    expect(scopeA.collectActiveToolDescriptors([])).toEqual([]);
    // Scope B remains completely unaffected
    expect(scopeB.collectActiveToolDescriptors([]).map((d) => d.name)).toEqual(["openTicket"]);
    disposeB();
  });

  it("caches manifest by catalogRevision when catalog has not changed (T04)", async () => {
    const scope = createSpotlightScope({ id: "cache-scope", includeGlobalAutoDiscovered: false });
    scope.registerActionGroup({
      ping: { description: "Ping", handler: () => "pong" },
    });
    const m1 = await scope.getOrCreateManifest({
      projectId: "demo",
      frontendBuildId: "b1",
      configuredTools: [],
    });
    const m2 = await scope.getOrCreateManifest({
      projectId: "demo",
      frontendBuildId: "b1",
      configuredTools: [],
    });
    expect(m1).toBe(m2); // Exact same cached object reference
  });

  it("supports a tool literally named 'actions' or 'resources' without colliding with config keys (T02)", () => {
    const bound = defineSpotlightBindings({
      actions: { description: "List actions", handler: () => ["a1"] },
      resources: { description: "List resources", handler: () => ["r1"] },
    });
    expect(bound.map((t) => t[Symbol.for("inupedia.spotlight.client-tool")].name)).toEqual([
      "actions",
      "resources",
    ]);
  });

  it("separates requiresReady and effects.waitFor so unrelated queries never block on slow engines (T05 / T06)", async () => {
    const scope = createSpotlightScope({ id: "ready-scope", includeGlobalAutoDiscovered: false });

    // Mount an unrelated slow engine that never becomes ready
    scope.registerReadySource("cesiumEngine", () => false, { timeoutMs: 2000 });

    let detailMounted = false;
    let detailMountedListeners: Array<() => void> = [];
    let openedId: string | null = null;
    let closedCount = 0;

    scope.registerActionGroup(
      {
        listTickets: {
          description: "Query tickets without waiting for Cesium",
          tier: "query",
          handler: () => [{ id: "T-1", title: "研发部待办" }],
        },
        openTicket: {
          description: "Open ticket detail panel",
          params: { id: { type: "string", required: true } },
          handler: ({ id }: { id: string }) => {
            openedId = id;
            setTimeout(() => {
              detailMounted = true;
              for (const fn of detailMountedListeners) fn();
            }, 25);
            return { opened: id };
          },
        },
      },
      {
        ready: {
          detail: {
            get: () => detailMounted,
            subscribe: (cb) => {
              detailMountedListeners.push(cb);
              return () => {
                detailMountedListeners = detailMountedListeners.filter((l) => l !== cb);
              };
            },
          },
        },
        effects: {
          openTicket: { waitFor: ["detail"], timeoutMs: 1000 },
        },
      },
    );

    const disposeDetail = scope.registerActionGroup(
      {
        closeTicketDetail: {
          description: "Close open ticket detail",
          handler: () => {
            detailMounted = false;
            closedCount += 1;
            return { closed: true };
          },
        },
      },
      { requiresReady: "detail" },
    );

    // 1. Before opening detail, closeTicketDetail is NOT active (detail is not ready)
    expect(scope.collectActiveToolDescriptors([]).map((t) => t.name).sort()).toEqual([
      "listTickets",
      "openTicket",
    ]);
    expect(scope.diagnoseToolAvailability("closeTicketDetail", [])).toMatchObject({
      available: false,
      reason: "not_ready",
      missingReadyConditions: ["detail"],
    });

    // 2. Unregistered ready condition must NEVER be treated as ready
    expect(scope.isBarrierReadySync("nonExistentCondition")).toBe(false);

    // 3. Running listTickets does NOT block on unrelated cesiumEngine!
    const t0 = Date.now();
    const listOutcome = await executeScopedSpotlightTool({
      scope,
      configuredTools: [],
      toolName: "listTickets",
      input: {},
    });
    expect(listOutcome.envelope.success).toBe(true);
    expect(Date.now() - t0).toBeLessThan(300);

    // 4. Running openTicket waits ONLY for 'detail' and immediately unlocks closeTicketDetail
    const openOutcome = await executeScopedSpotlightTool({
      scope,
      configuredTools: [],
      toolName: "openTicket",
      input: { id: "T-1" },
    });
    expect(openOutcome.envelope.success).toBe(true);
    expect(openedId).toBe("T-1");
    expect(openOutcome.activeDescriptors.map((t) => t.name).sort()).toEqual([
      "closeTicketDetail",
      "listTickets",
      "openTicket",
    ]);

    // 5. Delta computation emits exact add: ["closeTicketDetail"]
    const delta1 = computeActiveToolDelta({
      scopeId: scope.id,
      previousNames: new Set(["listTickets", "openTicket"]),
      nextNames: new Set(openOutcome.activeDescriptors.map((t) => t.name)),
      baseRevision: 0,
    });
    expect(delta1).toEqual({
      scopeId: scope.id,
      baseRevision: 0,
      revision: 1,
      add: ["closeTicketDetail"],
    });

    // 6. Close detail & unmount -> closeTicketDetail disappears and cannot be called
    const closeOutcome = await executeScopedSpotlightTool({
      scope,
      configuredTools: [],
      toolName: "closeTicketDetail",
      input: {},
    });
    expect(closeOutcome.envelope.success).toBe(true);
    expect(closedCount).toBe(1);
    disposeDetail();

    const staleCall = await executeScopedSpotlightTool({
      scope,
      configuredTools: [],
      toolName: "closeTicketDetail",
      input: {},
    });
    expect(staleCall.envelope.success).toBe(false);
    expect(staleCall.actionDispatched).toBe(false);
  });

  it("returns structured not_ready with actionDispatched=true when post-condition waitFor times out (T06)", async () => {
    const scope = createSpotlightScope({ id: "timeout-scope", includeGlobalAutoDiscovered: false });
    const spy = vi.fn(() => ({ started: true }));

    scope.registerActionGroup(
      {
        launchSlowModal: {
          description: "Launch modal that never becomes ready",
          handler: spy,
        },
      },
      {
        ready: { slowModal: () => false },
        effects: { launchSlowModal: { waitFor: ["slowModal"], timeoutMs: 60 } },
      },
    );

    const outcome = await executeScopedSpotlightTool({
      scope,
      configuredTools: [],
      toolName: "launchSlowModal",
      input: {},
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(outcome.actionDispatched).toBe(true);
    expect(outcome.envelope.success).toBe(false);
    if (!outcome.envelope.success) {
      expect(outcome.envelope.error.code).toBe("not_ready");
      expect(outcome.envelope.error.retryable).toBe(false);
      expect(outcome.envelope.error.details).toMatchObject({
        conditionName: "slowModal",
        actionDispatched: true,
        phase: "waitFor",
      });
    }
  });

  it("blocks execution when enabled() turns false before dispatch (permission revocation) (T05)", async () => {
    const scope = createSpotlightScope({ id: "perm-scope", includeGlobalAutoDiscovered: false });
    let canApprove = true;
    const executed = vi.fn();

    scope.registerActionGroup(
      {
        submitTicket: {
          description: "Submit ticket",
          confirm: true,
          handler: executed,
        },
      },
      { enabled: () => canApprove },
    );

    // Permission revoked during approval window
    canApprove = false;
    const outcome = await executeScopedSpotlightTool({
      scope,
      configuredTools: [],
      toolName: "submitTicket",
      input: {},
    });
    expect(executed).not.toHaveBeenCalled();
    expect(outcome.envelope.success).toBe(false);
    if (!outcome.envelope.success) {
      expect(outcome.envelope.error.code).toBe("TOOL_NOT_ACTIVE");
    }
  });

  it("re-resolves Resource items by stable ID and blocks ambiguous, unavailable, or unauthorized items (T06)", async () => {
    let items = [
      { id: "p-1", title: "蓝牙耳机", inStock: true, secret: false },
      { id: "p-2", title: "蓝牙耳机", inStock: true, secret: false },
      { id: "p-3", title: "限量主机", inStock: false, secret: false },
      { id: "p-4", title: "内部测试机", inStock: true, secret: true },
    ];
    const opened: string[] = [];

    const provider = createCollectionResourceProvider({
      name: "product",
      description: "可售商品",
      getItems: () => items,
      key: "id",
      label: "title",
      available: (p) => p.inStock,
      authorize: (p) => !p.secret,
      actions: {
        view: {
          description: "查看商品详情",
          handler: (p) => {
            opened.push(p.id);
            return { opened: p.id };
          },
        },
      },
    });

    const scope = createSpotlightScope({ id: "res-scope", includeGlobalAutoDiscovered: false });
    scope.registerTools(provider.tools);

    // Ambiguous name must fail with RESOURCE_AMBIGUOUS and zero handler call
    const amb = await executeScopedSpotlightTool({
      scope,
      configuredTools: [],
      toolName: "product_view",
      input: { query: "蓝牙耳机" },
    });
    expect(amb.envelope.success).toBe(false);
    if (!amb.envelope.success) {
      expect(amb.envelope.error.message).toContain("RESOURCE_AMBIGUOUS");
    }

    // Out-of-stock item must be blocked with RESOURCE_UNAVAILABLE
    const oos = await executeScopedSpotlightTool({
      scope,
      configuredTools: [],
      toolName: "product_view",
      input: { query: "p-3" },
    });
    expect(oos.envelope.success).toBe(false);
    if (!oos.envelope.success) {
      expect(oos.envelope.error.message).toContain("RESOURCE_UNAVAILABLE");
    }

    // Unauthorized item must be blocked with RESOURCE_FORBIDDEN
    const forbidden = await executeScopedSpotlightTool({
      scope,
      configuredTools: [],
      toolName: "product_view",
      input: { query: "p-4" },
    });
    expect(forbidden.envelope.success).toBe(false);
    if (!forbidden.envelope.success) {
      expect(forbidden.envelope.error.message).toContain("RESOURCE_FORBIDDEN");
    }

    // Exact valid ID succeeds
    const ok = await executeScopedSpotlightTool({
      scope,
      configuredTools: [],
      toolName: "product_view",
      input: { query: "p-1" },
    });
    expect(ok.envelope.success).toBe(true);
    expect(opened).toEqual(["p-1"]);
  });

  it("waitForCondition resolves on eventual truthy, fires onProgress once, and aborts/times out cleanly", async () => {
    expect(await waitForCondition(() => "ready", { timeoutMs: 100 })).toBe("ready");

    let attempts = 0;
    let progressCalls = 0;
    const val = await waitForCondition(
      () => {
        attempts += 1;
        return attempts >= 4 ? { ok: true } : null;
      },
      {
        timeoutMs: 1000,
        pollIntervalMs: 20,
        progressAfterMs: 30,
        onProgress: () => {
          progressCalls += 1;
        },
      },
    );
    expect(val).toEqual({ ok: true });
    expect(progressCalls).toBe(1);

    await expect(
      waitForCondition(() => false, {
        timeoutMs: 50,
        pollIntervalMs: 15,
        timeoutMessage: "MODEL_TIMEOUT",
      }),
    ).rejects.toThrow("MODEL_TIMEOUT");

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    await expect(
      waitForCondition(() => false, {
        timeoutMs: 2000,
        pollIntervalMs: 20,
        signal: ac.signal,
        timeoutMessage: "ABORTED",
      }),
    ).rejects.toThrow("ABORTED");
  });
});
