import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FrontendToolDescriptorV1 } from "@inupedia/spotlight-protocol";
import {
  CLIENT_TOOL_META,
  clearAutoDiscoveredToolsForTests,
  createSpotlightAppClient,
  defineSpotlightBindings,
  defineTool,
  getAutoDiscoveredTools,
} from "../src/index.js";
import { transformSpotlightClientTools } from "../src/vite/spotlightClientTools.js";
import {
  formatIntegrationCostReportMarkdown,
  generateIntegrationCostReport,
  generateProjectBindings,
  scanProjectCapabilities,
  verifyProjectIntegration,
} from "../src/node/index.js";

function createSseResponse(events: unknown[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const event of events) {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify(event)}\n\n`),
          );
        }
        controller.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } },
  );
}

function mockInitializeAndThreadResponses() {
  return [
    new Response(
      JSON.stringify({
        protocolVersion: "spotlight.app/1",
        serverInfo: {
          name: "@inupedia/spotlight-server",
          version: "1.0.0",
          runtime: "dsh",
        },
        projectId: "demo",
        acceptedManifestDigest: "digest-1",
        capabilitySession: {
          id: "cap-1",
          projectId: "demo",
          manifestDigest: "digest-1",
          createdAt: 1,
          expiresAt: 999999,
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
      { status: 200 },
    ),
    new Response(
      JSON.stringify({
        thread: {
          id: "thread-1",
          projectId: "demo",
          status: "idle",
          createdAt: 1,
        },
      }),
      { status: 200 },
    ),
    new Response(
      JSON.stringify({
        turn: {
          id: "turn-1",
          threadId: "thread-1",
          status: "in_progress",
          startedAt: 1,
        },
      }),
      { status: 200 },
    ),
  ];
}

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  clearAutoDiscoveredToolsForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Spotlight 1.0 Client Acceptance Suite (#1, #2, #3, #11, #12)", () => {
  const makeMutateTool = (onRun: () => void) =>
    defineTool({
      name: "deleteProject",
      description: "删除指定项目",
      tier: "mutate",
      sideEffect: "external",
      replayPolicy: "never",
      riskLevel: "high",
      requiresConfirmation: true,
      schema: {
        input: {
          type: "object",
          properties: { projectId: { type: "string" } },
          required: ["projectId"],
          additionalProperties: false,
        },
      },
      handler: async ({ projectId }: { projectId: string }) => {
        onRun();
        return { deleted: projectId };
      },
    });

  const makeAwaitingHostTurnEvents = (args: Record<string, unknown>) => [
    {
      type: "turn.started",
      at: 1,
      seq: 1,
      threadId: "thread-1",
      turnId: "turn-1",
      turn: {
        id: "turn-1",
        threadId: "thread-1",
        status: "in_progress",
        startedAt: 1,
      },
    },
    {
      type: "item.started",
      at: 2,
      seq: 2,
      threadId: "thread-1",
      turnId: "turn-1",
      item: {
        id: "item-1",
        type: "tool_call",
        target: "browser",
        tool: "deleteProject",
        arguments: args,
        startedAt: 2,
        status: "waiting_for_client",
        clientRequest: {
          correlationId: "corr-1",
          dispatch: 1,
          inputDigest: `sha256:${JSON.stringify(args)}`,
          approvalRequired: true,
        },
      },
    },
    {
      type: "turn.completed",
      at: 3,
      seq: 3,
      threadId: "thread-1",
      turnId: "turn-1",
      turn: {
        id: "turn-1",
        threadId: "thread-1",
        status: "completed",
        startedAt: 1,
      },
      finalResponse: "已处理",
      summary: {
        items: 1,
        toolCalls: 1,
        hostDispatches: 1,
        hostRedispatches: 0,
        elapsedMs: 5,
      },
    },
  ];

  it("Acceptance #1: fails closed (0 executions) when POST /approvals returns HTTP 500", async () => {
    let executed = 0;
    const tool = makeMutateTool(() => {
      executed += 1;
    });
    const args = { projectId: "proj-alpha" };
    const [initRes, threadRes, turnRes] = mockInitializeAndThreadResponses();

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(initRes)
      .mockResolvedValueOnce(threadRes)
      .mockResolvedValueOnce(turnRes)
      .mockResolvedValueOnce(
        createSseResponse(makeAwaitingHostTurnEvents(args)),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "boom" } }),
          { status: 500 },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const client = createSpotlightAppClient({
      serverUrl: "http://spotlight.test",
      projectId: "demo",
      tools: [tool],
      approveTool: async () => ({ approved: true }),
    });

    await expect(
      client.run("删除 proj-alpha", { threadId: "thread-1" }),
    ).rejects.toThrow();
    expect(executed).toBe(0);
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes("/approvals"))).toBe(true);
    expect(urls.some((u) => u.includes("/tool-results"))).toBe(false);
  });

  it("Acceptance #2: fails closed (0 executions) when server rejects approval with inputDigest mismatch (409 or mismatched ack digest)", async () => {
    let executed = 0;
    const tool = makeMutateTool(() => {
      executed += 1;
    });
    const args = { projectId: "proj-alpha" };
    const [initRes, threadRes, turnRes] = mockInitializeAndThreadResponses();

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(initRes)
      .mockResolvedValueOnce(threadRes)
      .mockResolvedValueOnce(turnRes)
      .mockResolvedValueOnce(
        createSseResponse(makeAwaitingHostTurnEvents(args)),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            status: "approved",
            correlationId: "corr-1",
            inputDigest: "tampered-digest-xyz",
          }),
          { status: 200 },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const client = createSpotlightAppClient({
      serverUrl: "http://spotlight.test",
      projectId: "demo",
      tools: [tool],
      approveTool: async () => ({ approved: true }),
    });

    await expect(
      client.run("删除 proj-alpha", { threadId: "thread-1" }),
    ).rejects.toThrow(/digest|approval/i);
    expect(executed).toBe(0);
  });

  it("P0-2: fails closed (0 executions) when POST /approvals returns bare { ok: true } without status='approved' & matching inputDigest", async () => {
    let executed = 0;
    const tool = makeMutateTool(() => {
      executed += 1;
    });
    const args = { projectId: "proj-alpha" };
    const [initRes, threadRes, turnRes] = mockInitializeAndThreadResponses();

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(initRes)
      .mockResolvedValueOnce(threadRes)
      .mockResolvedValueOnce(turnRes)
      .mockResolvedValueOnce(
        createSseResponse(makeAwaitingHostTurnEvents(args)),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const client = createSpotlightAppClient({
      serverUrl: "http://spotlight.test",
      projectId: "demo",
      tools: [tool],
      approveTool: async () => ({ approved: true }),
    });

    await expect(
      client.run("删除 proj-alpha", { threadId: "thread-1" }),
    ).rejects.toThrow(/receipt|digest|approval/i);
    expect(executed).toBe(0);
  });

  it("Acceptance #3 (Client): user denial skips tool execution and does NOT post duplicate /tool-results", async () => {
    let executed = 0;
    const tool = makeMutateTool(() => {
      executed += 1;
    });
    const args = { projectId: "proj-alpha" };
    const [initRes, threadRes, turnRes] = mockInitializeAndThreadResponses();

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(initRes)
      .mockResolvedValueOnce(threadRes)
      .mockResolvedValueOnce(turnRes)
      .mockResolvedValueOnce(
        createSseResponse(makeAwaitingHostTurnEvents(args)),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            status: "denied",
            correlationId: "corr-1",
          }),
          { status: 200 },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const client = createSpotlightAppClient({
      serverUrl: "http://spotlight.test",
      projectId: "demo",
      tools: [tool],
      approveTool: async () => ({ approved: false, reason: "用户取消" }),
    });

    const outcome = await client.run("删除 proj-alpha", {
      threadId: "thread-1",
    });
    expect(outcome.finalResponse).toBe("已处理");
    expect(executed).toBe(0);
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.filter((u) => u.includes("/approvals"))).toHaveLength(1);
    expect(urls.filter((u) => u.includes("/tool-results"))).toHaveLength(0);
  });

  it("Acceptance #11 (Vite centralized bindings): infers cross-file TS parameters & positional adapter from spotlight.config.ts with 0 edits to business file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spotlight-central-cfg-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "src", "api"), { recursive: true });

    const apiPath = join(dir, "src", "api", "reports.ts");
    writeFileSync(
      apiPath,
      `export type ReportStatus = "draft" | "published";
/** 归档指定报表 */
export async function archiveReport(reportId: string, status: ReportStatus = "published"): Promise<{ archived: string; status: string }> {
  return { archived: reportId, status };
}
`,
      "utf8",
    );

    const cfgPath = join(dir, "spotlight.config.ts");
    const cfgCode = `import { defineSpotlightBindings } from "@inupedia/spotlight";
import { archiveReport } from "./src/api/reports";

export default defineSpotlightBindings({
  archiveReport: {
    description: "归档指定月度报表",
    handler: archiveReport,
    confirm: true,
  },
});
`;
    writeFileSync(cfgPath, cfgCode, "utf8");

    const emittedTools: FrontendToolDescriptorV1[] = [];
    const transformed = transformSpotlightClientTools(cfgCode, cfgPath, (d) =>
      emittedTools.push(d),
    );
    expect(transformed).not.toBeNull();
    expect(transformed!.code).toContain("archiveReport(");
    expect(emittedTools).toHaveLength(1);
    const descriptor = emittedTools[0]!;
    expect(descriptor.name).toBe("archiveReport");
    expect(descriptor.tier).toBe("mutate");
    expect(descriptor.requiresConfirmation).toBe(true);
    expect(descriptor.inputSchema).toMatchObject({
      type: "object",
      required: ["reportId"],
      properties: {
        reportId: { type: "string" },
        status: { type: "string", enum: ["draft", "published"] },
      },
    });

    // Verify runtime positional argument adaptation in defineSpotlightBindings
    const calls: Array<[string, string | undefined]> = [];
    const rawBusinessFn = async (reportId: string, status = "published") => {
      calls.push([reportId, status]);
      return { archived: reportId, status };
    };
    defineSpotlightBindings({
      archiveReport: {
        description: "归档指定月度报表",
        handler: ((input: Record<string, unknown>) =>
          rawBusinessFn(
            input.reportId as string,
            input.status as string | undefined,
          )) as unknown as (input: unknown) => unknown,
        confirm: true,
      },
    });
    const discovered = getAutoDiscoveredTools();
    const runtimeTool = discovered.find(
      (t) => t[CLIENT_TOOL_META].name === "archiveReport",
    );
    expect(runtimeTool).toBeDefined();
    expect(runtimeTool![CLIENT_TOOL_META].requiresConfirmation).toBe(true);
    const res = await runtimeTool!({
      reportId: "R-2026-12",
      status: "draft",
    });
    expect(calls).toEqual([["R-2026-12", "draft"]]);
    expect(res).toEqual({ archived: "R-2026-12", status: "draft" });
  });

  it("Acceptance #12: statically scans L0/L1/L2/GATED/L3 capabilities and generates 11-metric zero-business-diff Integration Cost Report", () => {
    const dir = mkdtempSync(join(tmpdir(), "spotlight-scanner-10-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "src", "router"), { recursive: true });
    mkdirSync(join(dir, "src", "views"), { recursive: true });
    mkdirSync(join(dir, "src", "stores"), { recursive: true });
    mkdirSync(join(dir, "src", "components"), { recursive: true });

    writeFileSync(
      join(dir, "src", "router", "index.ts"),
      `import { createRouter, createWebHashHistory } from "vue-router";
export default createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: "/overview", name: "Overview", meta: { title: "工程总览" }, component: () => import("../views/Overview.vue") },
    { path: "/audit", name: "Audit", meta: { title: "审批中心" }, component: () => import("../views/Overview.vue") },
  ],
});
`,
      "utf8",
    );

    writeFileSync(
      join(dir, "src", "views", "Overview.vue"),
      `<template>
  <div>
    <el-tabs v-model="tab"><el-tab-pane label="进度" name="p" /></el-tabs>
    <el-form><el-form-item label="标段"><el-input v-model="kw" /></el-form-item></el-form>
    <el-table :data="rows" />
    <el-button>刷新列表</el-button>
    <el-button type="danger">删除标段</el-button>
    <el-button native-type="submit">提交审批</el-button>
  </div>
</template>
<script setup lang="ts">
import { ref } from "vue";
const tab = ref("p");
const kw = ref("");
const rows = ref([]);
</script>
`,
      "utf8",
    );

    writeFileSync(
      join(dir, "src", "stores", "projectStore.ts"),
      `import { defineStore } from "pinia";
export const useProjectStore = defineStore("project", () => {
  async function getProjectSummary(sectionId: string) {
    return { sectionId };
  }
  async function deleteProjectRecord(sectionId: string) {
    return { deleted: sectionId };
  }
  return { getProjectSummary, deleteProjectRecord };
});
`,
      "utf8",
    );

    writeFileSync(
      join(dir, "src", "components", "GisMap.vue"),
      `<template><div /></template>
<script setup lang="ts">
import * as Cesium from "cesium";
void Cesium;
</script>
`,
      "utf8",
    );

    writeFileSync(
      join(dir, "spotlight.config.ts"),
      `import { defineSpotlightBindings } from "@inupedia/spotlight";
export default defineSpotlightBindings({
  getProjectSummary: {
    description: "查询项目概览",
    handler: () => ({}),
  },
  archiveProjectRecord: {
    description: "归档项目记录",
    handler: () => ({}),
    confirm: true,
  },
});
`,
      "utf8",
    );

    writeFileSync(
      join(dir, "src", "main.ts"),
      `import { createApp } from "vue";
import { createSpotlight, elementPlusAdapter } from "@inupedia/spotlight";
import "../spotlight.config";
createApp({}).use(createSpotlight({ projectId: "demo", serverUrl: "/api", adapters: [elementPlusAdapter()] }));
`,
      "utf8",
    );

    const scan = scanProjectCapabilities({ projectRoot: dir });
    expect(scan.routes).toHaveLength(2);
    expect(scan.l1UiSurfaces).toHaveLength(1);
    expect(scan.l1UiSurfaces[0]!.gatedButtons).toEqual(
      expect.arrayContaining(["删除标段", "提交审批"]),
    );
    expect(scan.l1UiSurfaces[0]!.safeButtons).toContain("刷新列表");
    expect(scan.l3Modules).toHaveLength(1);
    expect(scan.l3Modules[0]!.engines).toEqual(["cesium"]);

    const report = generateIntegrationCostReport({ projectRoot: dir });
    expect(report.metrics.modifiedBusinessFilesCount).toBe(0);
    expect(report.metrics.spotlightConfigFilesCount).toBe(1);
    expect(report.metrics.entryBootstrapFiles).toEqual(["src/main.ts"]);
    expect(report.metrics.manualSkillsCount).toBe(0);
    expect(report.metrics.unconfirmedMutateToolsCount).toBe(0);
    expect(report.metrics.usesElementPlusAdapter).toBe(true);
    expect(report.metrics.gatedCandidatesCount).toBeGreaterThanOrEqual(1);
    expect(report.metrics.gatedTemplateButtonsCount).toBe(2);

    const markdown = formatIntegrationCostReportMarkdown(report);
    expect(markdown).toContain("11-Point Integration Cost Scorecard");
    expect(markdown).toContain("Zero AST SDK references");
  });

  it("P1-2 & P1-3: auto-generates safe L2 bindings (blocking auth/GATED) and proves Git-baseline diff catches hidden business file refactors", () => {
    const dir = mkdtempSync(join(tmpdir(), "spotlight-git-baseline-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "src", "api"), { recursive: true });
    mkdirSync(join(dir, "src", "stores"), { recursive: true });
    mkdirSync(join(dir, "src", "views"), { recursive: true });

    writeFileSync(
      join(dir, "src", "api", "orders.ts"),
      `/** 查询订单列表 */
export async function listOrders(keyword: string, page = 1) {
  return { keyword, page };
}
/** 删除订单 */
export async function deleteOrder(orderId: string) {
  return { deleted: orderId };
}
`,
      "utf8",
    );
    writeFileSync(
      join(dir, "src", "api", "auth.ts"),
      `export async function getAuthToken() { return "secret"; }\n`,
      "utf8",
    );
    writeFileSync(
      join(dir, "src", "stores", "orderStore.ts"),
      `import { defineStore } from "pinia";
export const useOrderStore = defineStore("orders", () => {
  function filterByStatus(status: string) {
    return status;
  }
  function archiveClosedOrders(ids: string[]) {
    return ids;
  }
  return { filterByStatus, archiveClosedOrders };
});
`,
      "utf8",
    );
    writeFileSync(
      join(dir, "src", "views", "OrderList.vue"),
      `<template><div><el-table :data="[]" /></div></template>\n<script setup lang="ts">\nconst title = "订单管理";\nvoid title;\n</script>\n`,
      "utf8",
    );
    writeFileSync(
      join(dir, "src", "main.ts"),
      `import { createApp } from "vue";\ncreateApp({}).mount("#app");\n`,
      "utf8",
    );

    // Initialize real Git baseline BEFORE Spotlight integration
    execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "ci@inupedia.test"], {
      cwd: dir,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.name", "Spotlight CI"], {
      cwd: dir,
      stdio: "ignore",
    });
    execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "baseline"], {
      cwd: dir,
      stdio: "ignore",
    });

    // 1. Run `spotlight generate` + 1-line main.ts bootstrap -> 0 business files touched!
    const gen = generateProjectBindings({
      projectRoot: dir,
      overrides: {
        listOrders: { description: "按关键词分页查询订单列表" },
      },
    });
    expect(gen.generatedTools).toEqual(
      expect.arrayContaining(["listOrders", "order_filterByStatus"]),
    );
    // Sensitive auth & GATED mutations are strictly excluded/blocked!
    expect(gen.generatedTools).not.toContain("getAuthToken");
    expect(gen.generatedTools).not.toContain("deleteOrder");
    expect(gen.generatedTools).not.toContain("order_archiveClosedOrders");
    expect(gen.skippedExcluded).toContain("getAuthToken");
    expect(gen.blockedGated.length).toBeGreaterThanOrEqual(2);

    writeFileSync(join(dir, "spotlight.generated.ts"), gen.code, "utf8");
    // Verify Vite compiler infers cross-file schema on auto-generated spotlight.generated.ts!
    const emittedFromGen: FrontendToolDescriptorV1[] = [];
    const transformedGen = transformSpotlightClientTools(
      gen.code,
      join(dir, "spotlight.generated.ts"),
      (d) => emittedFromGen.push(d),
    );
    expect(transformedGen).not.toBeNull();
    expect(
      emittedFromGen.find((t) => t.name === "listOrders")?.inputSchema,
    ).toMatchObject({
      required: ["keyword"],
      properties: {
        keyword: { type: "string" },
        page: { type: "number" },
      },
    });

    writeFileSync(
      join(dir, "src", "main.ts"),
      `import { createApp } from "vue";\nimport { createSpotlight, elementPlusAdapter } from "@inupedia/spotlight";\ncreateApp({}).use(createSpotlight({ projectId: "orders", serverUrl: "/api", adapters: [elementPlusAdapter()] })).mount("#app");\n`,
      "utf8",
    );

    const cleanVerify = verifyProjectIntegration({
      projectRoot: dir,
      gitBase: "HEAD",
      maxModifiedBusinessFiles: 0,
    });
    expect(cleanVerify.ok).toBe(true);
    expect(cleanVerify.report.gitDiff).toMatchObject({
      baseRef: "HEAD",
      modifiedBusinessFilesCount: 0,
      businessLinesAdded: 0,
    });
    expect(cleanVerify.report.metrics.generatedBindingFilesCount).toBe(1);

    // 2. Now refactor a business Vue file WITHOUT importing @inupedia/spotlight -> Git diff MUST catch it!
    writeFileSync(
      join(dir, "src", "views", "OrderList.vue"),
      `<template><div><el-table :data="rows" /></div></template>\n<script setup lang="ts">\nconst rows = [{ id: 1 }, { id: 2 }];\nexport function extractedHelper() { return rows.length; }\n</script>\n`,
      "utf8",
    );

    const refactoredVerify = verifyProjectIntegration({
      projectRoot: dir,
      gitBase: "HEAD",
      maxModifiedBusinessFiles: 0,
    });
    expect(refactoredVerify.ok).toBe(false);
    expect(refactoredVerify.report.metrics.sdkReferencedBusinessFilesCount).toBe(0);
    expect(refactoredVerify.report.metrics.modifiedBusinessFilesCount).toBe(1);
    expect(refactoredVerify.report.gitDiff?.modifiedBusinessFiles).toEqual([
      "src/views/OrderList.vue",
    ]);
    expect(
      refactoredVerify.report.gitDiff?.businessLinesAdded,
    ).toBeGreaterThan(0);
  });

  it("1.1 Risk Classifier & Lazy Bindings: inspects AST body even on get* functions, separates POST query vs uncertain POST, and emits lazy dynamic imports", () => {
    const dir = mkdtempSync(join(tmpdir(), "spotlight-risk-5tier-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "src", "api"), { recursive: true });

    writeFileSync(
      join(dir, "src", "api", "reservoir.ts"),
      `import axios from "axios";
/** 伪装成 get 前缀但内部执行 DELETE 的危险函数 */
export async function getReservoirAndDeleteCache(id: string) {
  return axios.delete("/api/reservoir/" + id);
}
/** 明确的 POST 分页只读查询接口 */
export async function queryReservoirLevels(stationCode: string) {
  return axios.post("/api/reservoir/query", { stationCode });
}
/** 语义不明确的未知 POST 接口（即使以 get 开头也必须归为 UNCERTAIN 待审） */
export async function getDispatchedTaskResult(taskId: string) {
  return axios.post("/api/tasks/execute", { taskId });
}
/** 模糊动作命名（process/handle/execute）归为 UNCERTAIN */
export async function processTelemetryBatch(batchId: string) {
  return batchId;
}
/** 明确导航动作 */
export function flyToReservoirGate(gateId: string) {
  return { gateId };
}
`,
      "utf8",
    );

    const scan = scanProjectCapabilities({ projectRoot: dir });
    const byName = new Map(scan.candidates.map((c) => [c.name, c]));

    // 1. get* with hidden DELETE -> high_risk (GATED)
    expect(byName.get("getReservoirAndDeleteCache")).toMatchObject({
      classification: "GATED",
      riskCategory: "high_risk",
    });
    // 2. POST to /query -> safe_readonly (L2)
    expect(byName.get("queryReservoirLevels")).toMatchObject({
      classification: "L2",
      riskCategory: "safe_readonly",
    });
    // 3. get* with POST to /execute -> explicit_write or high_risk or uncertain (never L2!)
    expect(byName.get("getDispatchedTaskResult")?.classification).not.toBe("L2");
    // 4. process* -> UNCERTAIN (held for review)
    expect(byName.get("processTelemetryBatch")).toMatchObject({
      classification: "UNCERTAIN",
      riskCategory: "uncertain",
    });
    // 5. flyTo* -> safe_navigation (L2)
    expect(byName.get("flyToReservoirGate")).toMatchObject({
      classification: "L2",
      riskCategory: "safe_navigation",
    });

    // Auto-generation ONLY includes safe L2 and uses lazy dynamic `await import(...)`!
    const gen = generateProjectBindings({ projectRoot: dir });
    expect(gen.generatedTools).toEqual(
      expect.arrayContaining(["queryReservoirLevels", "flyToReservoirGate"]),
    );
    expect(gen.generatedTools).not.toContain("getReservoirAndDeleteCache");
    expect(gen.generatedTools).not.toContain("getDispatchedTaskResult");
    expect(gen.generatedTools).not.toContain("processTelemetryBatch");
    expect(gen.skippedUncertain.length).toBeGreaterThanOrEqual(1);
    expect(gen.code).toContain('await import("./src/api/reservoir")');
    expect(gen.code).not.toMatch(/^import\s+\{[^}]*queryReservoirLevels/m);
  });
});
