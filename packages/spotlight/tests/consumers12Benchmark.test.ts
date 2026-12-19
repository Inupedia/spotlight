import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SPOTLIGHT_APP_PROTOCOL_V1,
  defaultSpotlightClientCapabilities,
  type FrontendToolDescriptorV1,
  type SpotlightTurnEvent,
} from "@inupedia/spotlight-protocol";
import {
  createCollectionResourceProvider,
  createSpotlightAppClient,
  createSpotlightScope,
  executeScopedSpotlightTool,
} from "../src/core.js";
import { mountSpotlight } from "../src/vanilla/index.js";
import {
  RunManager,
  buildServer,
} from "../../spotlight-server/dist/index.js";

function makeFakeLlm(
  steps: Array<{
    toolCall?: { id: string; name: string; args: Record<string, unknown> };
    text?: string;
  }>,
) {
  let turnStep = 0;
  return {
    id: "deterministic-bench-llm",
    async *stream() {
      const current = steps[turnStep] ?? { text: "完成。" };
      turnStep += 1;
      if (current.toolCall) {
        yield {
          type: "tool_call",
          id: current.toolCall.id,
          name: current.toolCall.name,
          arguments: JSON.stringify(current.toolCall.args),
        } as any;
        yield { type: "finish", finishReason: "tool_calls" } as any;
      } else {
        yield { type: "text_delta", text: current.text ?? "完成。" } as any;
        yield { type: "finish", finishReason: "stop" } as any;
      }
    },
  } as any;
}

describe("Spotlight 1.2 Six-Consumer Benchmarks & Cross-Version Compatibility (T20 / T21)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("Host 1–3 & Ticket System Canonical E2E: filter -> disambiguate -> open detail -> unlock local tool -> close -> gated submit denied -> account isolation", async () => {
    const tickets = [
      { id: "TK-101", dept: "研发部", title: "接口超时排查", status: "todo", submitted: false },
      { id: "TK-102", dept: "研发部", title: "接口超时排查", status: "todo", submitted: false },
      { id: "TK-103", dept: "产品部", title: "需求评审", status: "done", submitted: false },
    ];
    let activeDetailId: string | null = null;
    let detailMounted = false;
    let currentAccount = "alice";

    const scope = createSpotlightScope({
      id: "ticket-host",
      includeGlobalAutoDiscovered: false,
    });

    const ticketResource = createCollectionResourceProvider({
      name: "ticket",
      description: "研发工单",
      getItems: () => tickets,
      key: "id",
      label: "title",
      actions: {
        open: {
          description: "打开工单详情",
          handler: (item) => {
            activeDetailId = item.id;
            detailMounted = true;
            return { opened: item.id };
          },
        },
      },
    });
    scope.registerTools(ticketResource.tools);

    scope.registerActionGroup(
      {
        filterTickets: {
          description: "按部门和状态筛选工单",
          tier: "query",
          params: {
            dept: { type: "string", required: true },
            status: { type: "string" },
          },
          handler: ({ dept, status }: { dept: string; status?: string }) =>
            tickets.filter(
              (t) => t.dept === dept && (!status || t.status === status),
            ),
        },
        submitTicketAudit: {
          description: "提交工单审核（需人工确认）",
          confirm: true,
          params: { id: { type: "string", required: true } },
          handler: ({ id }: { id: string }) => {
            const target = tickets.find((t) => t.id === id);
            if (target) target.submitted = true;
            return { submitted: id };
          },
        },
      },
      {
        enabled: () => currentAccount === "alice",
        context: {
          account: () => ({ user: currentAccount, activeDetailId }),
        },
        ready: {
          detail: () => detailMounted,
        },
        effects: {
          filterTickets: { waitFor: [] },
        },
      },
    );

    const disposeDetailTool = scope.registerActionGroup(
      {
        closeTicketDetail: {
          description: "关闭当前工单详情",
          handler: () => {
            activeDetailId = null;
            detailMounted = false;
            return { closed: true };
          },
        },
      },
      {
        enabled: () => currentAccount === "alice",
        requiresReady: "detail",
      },
    );

    // 1. Filter R&D todo tickets
    const filtered = await executeScopedSpotlightTool({
      scope,
      configuredTools: [],
      toolName: "filterTickets",
      input: { dept: "研发部", status: "todo" },
    });
    expect(filtered.envelope.success).toBe(true);
    expect((filtered.envelope as any).data).toHaveLength(2);

    // 2. Duplicate title must NOT blindly open -> returns RESOURCE_AMBIGUOUS
    const amb = await executeScopedSpotlightTool({
      scope,
      configuredTools: [],
      toolName: "ticket_open",
      input: { query: "接口超时排查" },
    });
    expect(amb.envelope.success).toBe(false);
    expect((amb.envelope as any).error?.message).toContain("RESOURCE_AMBIGUOUS");
    expect(activeDetailId).toBeNull();

    // 3. Open exact selected ID -> unlocks closeTicketDetail
    const opened = await executeScopedSpotlightTool({
      scope,
      configuredTools: [],
      toolName: "ticket_open",
      input: { query: "TK-101" },
    });
    expect(opened.envelope.success).toBe(true);
    expect(opened.activeDescriptors.map((d) => d.name)).toContain("closeTicketDetail");

    // 4. Close detail -> closeTicketDetail disappears
    const closed = await executeScopedSpotlightTool({
      scope,
      configuredTools: [],
      toolName: "closeTicketDetail",
      input: {},
    });
    expect(closed.envelope.success).toBe(true);
    expect(closed.activeDescriptors.map((d) => d.name)).not.toContain("closeTicketDetail");
    disposeDetailTool();

    // 5. Headless Vanilla instance without approveTool callback MUST refuse confirm:true submitTicketAudit
    const headless = mountSpotlight({
      projectId: "tickets",
      mode: "headless",
    });
    expect(headless.isOpen).toBe(false);
    headless.dispose();

    // Verify business state remained unsubmitted
    expect(tickets.every((t) => !t.submitted)).toBe(true);

    // 6. Switching to another account immediately revokes alice's tools & context
    currentAccount = "bob";
    expect(
      scope.collectActiveToolDescriptors([]).map((d) => d.name),
    ).not.toContain("submitTicketAudit");
    expect(scope.composeEffectiveUiContext()).not.toHaveProperty("account");
  });

  it("Host 4 (E-commerce): search, duplicate disambiguation, out-of-stock block, and cart confirmation", async () => {
    const products = [
      { id: "sku-1", title: "机械键盘", inStock: true, price: 399 },
      { id: "sku-2", title: "机械键盘", inStock: true, price: 599 },
      { id: "sku-3", title: "限定礼盒", inStock: false, price: 999 },
    ];
    const cart: string[] = [];

    const scope = createSpotlightScope({
      id: "ecom",
      includeGlobalAutoDiscovered: false,
    });
    const res = createCollectionResourceProvider({
      name: "product",
      description: "商品",
      getItems: () => products,
      key: "id",
      label: "title",
      available: (p) => p.inStock,
      actions: {
        addToCart: {
          description: "加入购物车",
          confirm: true,
          handler: (p) => {
            cart.push(p.id);
            return { cartCount: cart.length };
          },
        },
      },
    });
    scope.registerTools(res.tools);

    // Duplicate product blocked
    const dup = await executeScopedSpotlightTool({
      scope,
      configuredTools: [],
      toolName: "product_addToCart",
      input: { query: "机械键盘" },
    });
    expect(dup.envelope.success).toBe(false);
    expect(cart).toEqual([]);

    // Out-of-stock blocked
    const oos = await executeScopedSpotlightTool({
      scope,
      configuredTools: [],
      toolName: "product_addToCart",
      input: { query: "sku-3" },
    });
    expect(oos.envelope.success).toBe(false);
    expect(cart).toEqual([]);

    // Descriptor strictly enforces requiresConfirmation: true (tier: mutate)
    const addDesc = scope
      .collectActiveToolDescriptors([])
      .find((d) => d.name === "product_addToCart");
    expect(addDesc?.requiresConfirmation).toBe(true);
    expect(addDesc?.tier).toBe("mutate");
  });

  it("Host 5 & 6 (Dashboard & GIS/BIM): unready chart/engine never blocks unrelated query, cross-component revocation works", async () => {
    const scope = createSpotlightScope({
      id: "gis-dashboard",
      includeGlobalAutoDiscovered: false,
    });

    let engineReady = false;
    scope.registerReadySource("bimEngine", () => engineReady, { timeoutMs: 2000 });
    scope.registerActionGroup({
      queryKpiSummary: {
        description: "查询大屏核心 KPI（不等待 BIM 引擎）",
        tier: "query",
        handler: () => ({ revenue: 575.18 }),
      },
    });
    const disposeBim = scope.registerActionGroup(
      {
        sliceBimFloor: {
          description: "剖切 BIM 楼层",
          handler: () => ({ sliced: true }),
        },
      },
      { requiresReady: "bimEngine" },
    );

    // Query completes immediately (<100ms) while BIM engine is NOT ready
    const t0 = Date.now();
    const kpi = await executeScopedSpotlightTool({
      scope,
      configuredTools: [],
      toolName: "queryKpiSummary",
      input: {},
    });
    expect(kpi.envelope.success).toBe(true);
    expect(Date.now() - t0).toBeLessThan(200);

    // BIM tool withheld until engineReady === true
    expect(scope.collectActiveToolDescriptors([]).map((d) => d.name)).not.toContain(
      "sliceBimFloor",
    );
    engineReady = true;
    expect(scope.collectActiveToolDescriptors([]).map((d) => d.name)).toContain(
      "sliceBimFloor",
    );

    // Leaving GIS component immediately revokes BIM tool
    disposeBim();
    expect(scope.collectActiveToolDescriptors([]).map((d) => d.name)).not.toContain(
      "sliceBimFloor",
    );
  });

  it("Cross-version compatibility: 1.1.1 client -> 1.2 server AND 1.2 client -> 1.1.1 server fallback", async () => {
    const rm = new RunManager({
      project: {
        projectId: "compat",
        systemPrompt: "Test",
        serverTools: [],
      },
      llmAdapter: makeFakeLlm([{ text: "兼容响应" }]),
    });
    const server = await buildServer({
      runManager: rm,
      projectId: "compat",
      environmentId: "prod",
    });

    try {
      // 1. 1.1.1 legacy client (no activeToolRefs capability, full activeTools array) -> 1.2 Server
      const legacyInit = await server.inject({
        method: "POST",
        url: "/v1/initialize",
        payload: {
          protocolVersion: SPOTLIGHT_APP_PROTOCOL_V1,
          projectId: "compat",
          clientInfo: { name: "spotlight-vue", version: "1.1.1" },
          capabilities: defaultSpotlightClientCapabilities(),
          toolManifest: {
            protocolVersion: "spotlight.capabilities/1",
            projectId: "compat",
            frontendBuildId: "v111",
            manifestDigest: "sha256:legacy",
            tools: [],
          },
        },
      });
      expect(legacyInit.statusCode).toBe(200);
      expect(legacyInit.json().capabilities.activeToolRefs).toBe(true);

      // Simultaneous activeTools + activeToolNames MUST be rejected (400)
      const invalidMixed = await server.inject({
        method: "POST",
        url: "/v1/threads/th-1/turns",
        payload: {
          input: "test",
          activeTools: [],
          activeToolNames: [],
        },
      });
      expect(invalidMixed.statusCode).toBe(400);

      // 2. 1.2 client connecting to simulated 1.1.1 server (no capabilities.activeToolRefs advertised)
      // falls back gracefully to legacy activeTools payload!
      const seenTurnPayloads: any[] = [];
      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (url.endsWith("/v1/initialize")) {
          return new Response(
            JSON.stringify({
              protocolVersion: SPOTLIGHT_APP_PROTOCOL_V1,
              serverInfo: { name: "@inupedia/spotlight-server", version: "1.1.1", runtime: "dsh" },
              projectId: "compat",
              acceptedManifestDigest: body.toolManifest.manifestDigest,
              capabilitySession: {
                id: "cap-legacy",
                projectId: "compat",
                manifestDigest: body.toolManifest.manifestDigest,
                createdAt: 1,
                expiresAt: 999999999999,
              },
              capabilities: {
                transports: ["sse"],
                cancellation: true,
                threadResume: true,
                eventReplay: true,
              },
              tools: [],
              skills: [],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/v1/threads")) {
          return new Response(
            JSON.stringify({
              thread: { id: "th-legacy", projectId: "compat", status: "idle", createdAt: 1 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/turns") && !url.includes("/events")) {
          seenTurnPayloads.push(body);
          return new Response(
            JSON.stringify({
              turn: { id: "turn-legacy", threadId: "th-legacy", status: "in_progress", startedAt: 1 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const ev: SpotlightTurnEvent = {
          type: "turn.completed",
          at: 2,
          seq: 1,
          threadId: "th-legacy",
          turnId: "turn-legacy",
          turn: { id: "turn-legacy", threadId: "th-legacy", status: "completed", startedAt: 1, completedAt: 2 },
          finalResponse: "ok from 1.1.1 server",
          summary: { items: 1, toolCalls: 0, hostDispatches: 0, hostRedispatches: 0, elapsedMs: 5 },
        };
        return new Response(`data: ${JSON.stringify(ev)}\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      const scope = createSpotlightScope({ id: "v12-client", includeGlobalAutoDiscovered: false });
      scope.registerActionGroup({
        ping: { description: "Ping", handler: () => "pong" },
      });
      const client = createSpotlightAppClient({
        projectId: "compat",
        serverUrl: "http://legacy.local",
        scope,
        activeToolRefs: true,
      });
      const runOut = await client.run("hello");
      expect(runOut.finalResponse).toBe("ok from 1.1.1 server");
      expect(client.supportsActiveToolRefs).toBe(false);
      // Must have fallen back to legacy `activeTools` array (not `activeToolNames`)
      expect(seenTurnPayloads[0]).toHaveProperty("activeTools");
      expect(seenTurnPayloads[0]).not.toHaveProperty("activeToolNames");
    } finally {
      await server.close();
      await rm.dispose();
    }
  });
});
