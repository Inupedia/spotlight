import { describe, expect, it } from "vitest";
import {
  CAPABILITY_ERROR_CODES_V1,
  SPOTLIGHT_APP_PROTOCOL_V1,
  createNotReadyToolFailure,
  defaultSpotlightClientCapabilities,
  validateSpotlightWorkflowDefinition,
  type HostToolResultRequest,
  type HostToolResultResponse,
  type SpotlightActiveToolsResyncRequest,
  type SpotlightInitializeRequest,
  type SpotlightInitializeResponse,
  type SpotlightTurnStartRequest,
  type SpotlightWorkflowDefinitionV1,
} from "../src/index.js";

describe("Spotlight 1.2 protocol contracts (T02)", () => {
  it("supports optional activeToolRefs capability negotiation without breaking 1.1.1 defaults", () => {
    const legacyCaps = defaultSpotlightClientCapabilities();
    expect(legacyCaps.activeToolRefs).toBeUndefined();

    const v12Caps = defaultSpotlightClientCapabilities({ activeToolRefs: true });
    expect(v12Caps.activeToolRefs).toBe(true);

    const initReq: SpotlightInitializeRequest = {
      protocolVersion: SPOTLIGHT_APP_PROTOCOL_V1,
      projectId: "tickets",
      environmentId: "staging",
      instanceId: "app-1",
      skillVersion: "sha256:abc",
      configRevision: "rev-3",
      clientInfo: { name: "@inupedia/spotlight", version: "1.2.0" },
      capabilities: v12Caps,
      toolManifest: {
        protocolVersion: "spotlight.capabilities/1",
        projectId: "tickets",
        frontendBuildId: "build-1",
        manifestDigest: "sha256:manifest",
        tools: [],
      },
    };
    expect(initReq.capabilities.activeToolRefs).toBe(true);

    const initRes: SpotlightInitializeResponse = {
      protocolVersion: SPOTLIGHT_APP_PROTOCOL_V1,
      serverInfo: { name: "@inupedia/spotlight-server", version: "1.2.0", runtime: "dsh" },
      projectId: "tickets",
      environmentId: "staging",
      configRevision: "rev-3",
      acceptedManifestDigest: "sha256:manifest",
      capabilitySession: {
        id: "cap_1",
        projectId: "tickets",
        manifestDigest: "sha256:manifest",
        createdAt: 1,
        expiresAt: 1000,
      },
      capabilities: {
        transports: ["sse"],
        cancellation: true,
        threadResume: true,
        eventReplay: true,
        activeToolRefs: true,
      },
      tools: [],
      skills: [],
    };
    expect(initRes.capabilities.activeToolRefs).toBe(true);
  });

  it("represents legacy full activeTools, 1.2 activeToolNames snapshot, delta, and resync payloads", () => {
    const turnStart: SpotlightTurnStartRequest = {
      input: "打开研发部上周的待办工单",
      scopeId: "scope-main",
      activeToolNames: ["openTicket"],
      activeToolRevision: 0,
      activeToolUpdates: [
        {
          name: "navigate_to",
          inputSchemaEnumUpdates: { path: ["/tickets", "/settings"] },
        },
      ],
    };
    expect(turnStart.activeToolNames).toEqual(["openTicket"]);

    const emptyActive: SpotlightTurnStartRequest = {
      input: "你好",
      scopeId: "scope-empty",
      activeToolNames: [],
      activeToolRevision: 0,
    };
    expect(emptyActive.activeToolNames).toEqual([]);

    const deltaResult: HostToolResultRequest = {
      correlationId: "corr-1",
      success: true,
      output: { ok: true },
      scopeId: "scope-main",
      activeToolDelta: {
        scopeId: "scope-main",
        baseRevision: 0,
        revision: 1,
        add: ["closeTicketDetail"],
        remove: [],
      },
    };
    const res: HostToolResultResponse = { ok: true, acceptedRevision: 1 };
    expect(deltaResult.activeToolDelta?.revision).toBe(res.acceptedRevision);

    const resync: SpotlightActiveToolsResyncRequest = {
      scopeId: "scope-main",
      baseRevision: 1,
      revision: 2,
      activeToolNames: ["openTicket"],
    };
    expect(resync.activeToolNames).toEqual(["openTicket"]);
  });

  it("includes 1.2 error codes and structured not_ready failure envelope", () => {
    expect(CAPABILITY_ERROR_CODES_V1).toContain("ACTIVE_SET_STALE");
    expect(CAPABILITY_ERROR_CODES_V1).toContain("CAPABILITY_SESSION_EXPIRED");
    expect(CAPABILITY_ERROR_CODES_V1).toContain("TOOL_NOT_ACTIVE");
    expect(CAPABILITY_ERROR_CODES_V1).toContain("NOT_READY");

    const failure = createNotReadyToolFailure({
      conditionName: "detail",
      elapsedMs: 4000,
      actionDispatched: true,
      phase: "waitFor",
    });
    expect(failure.success).toBe(false);
    expect(failure.error.code).toBe("not_ready");
    expect(failure.error.retryable).toBe(false);
    expect(failure.error.details).toMatchObject({
      conditionName: "detail",
      elapsedMs: 4000,
      actionDispatched: true,
    });
  });

  it("validates bounded declarative workflows and rejects cycles, unreachable steps, and unknown tools", () => {
    const validWorkflow: SpotlightWorkflowDefinitionV1 = {
      id: "customer-contract",
      name: "查询客户并查看合同",
      description: "查询客户 -> 重名询问 -> 打开详情 -> 查看合同",
      entryStepId: "find_customer",
      maxSteps: 8,
      timeoutMs: 30_000,
      inputs: { query: { type: "string", required: true } },
      steps: [
        {
          id: "find_customer",
          kind: "tool",
          tool: "searchCustomers",
          target: "server",
          args: { q: { $input: "query" } },
          next: "check_count",
        },
        {
          id: "check_count",
          kind: "condition",
          when: { left: { $step: "find_customer", path: "count" }, op: "gt", right: 1 },
          then: "pick_customer",
          else: "open_detail",
        },
        {
          id: "pick_customer",
          kind: "ask",
          question: "请选择要查看的客户",
          optionsFrom: { $step: "find_customer", path: "items", labelField: "name", valueField: "id" },
          next: "open_detail",
        },
        {
          id: "open_detail",
          kind: "tool",
          tool: "openCustomerDetail",
          target: "browser",
          args: { id: { $step: "find_customer", path: "firstId" } },
          next: "done",
        },
        {
          id: "done",
          kind: "finish",
          summary: "已打开客户详情",
        },
      ],
    };

    const ok = validateSpotlightWorkflowDefinition(validWorkflow, {
      knownTools: new Set(["searchCustomers", "openCustomerDetail"]),
    });
    expect(ok.valid).toBe(true);
    expect(ok.issues).toEqual([]);

    const cyclic: SpotlightWorkflowDefinitionV1 = {
      ...validWorkflow,
      steps: [
        { id: "a", kind: "tool", tool: "searchCustomers", next: "b" },
        { id: "b", kind: "tool", tool: "openCustomerDetail", next: "a" },
        { id: "orphan", kind: "finish" },
      ],
      entryStepId: "a",
    };
    const bad = validateSpotlightWorkflowDefinition(cyclic, {
      knownTools: new Set(["searchCustomers"]),
    });
    expect(bad.valid).toBe(false);
    expect(bad.issues.map((i) => i.code)).toEqual(
      expect.arrayContaining([
        "WORKFLOW_CYCLE_DETECTED",
        "WORKFLOW_UNREACHABLE_STEP",
        "WORKFLOW_MISSING_TOOL",
      ]),
    );
  });
});
