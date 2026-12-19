import { describe, expect, it, vi } from "vitest";
import {
  SPOTLIGHT_APP_PROTOCOL_V1,
  defaultSpotlightClientCapabilities,
  type FrontendToolDescriptorV1,
  type SpotlightWorkflowDefinitionV1,
} from "@inupedia/spotlight-protocol";
import {
  SpotlightPolicyEngine,
  SpotlightProjectRegistry,
  TurnActiveToolTracker,
  buildMultiProjectServer,
  executeBoundedWorkflow,
  mergeProjectAndClientSkills,
  signScopedJwt,
} from "../src/index.js";
import { RunManager } from "../src/runManager.js";

function makeTool(
  name: string,
  extra: Partial<FrontendToolDescriptorV1> = {},
): FrontendToolDescriptorV1 {
  return {
    name,
    version: "1.0.0",
    description: `Tool ${name}`,
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", enum: ["/tickets"] },
      },
      additionalProperties: false,
    },
    tier: "navigate",
    sideEffect: "ui",
    replayPolicy: "safe",
    riskLevel: "low",
    requiresConfirmation: false,
    ...extra,
  };
}

function makeMinimalRunManager(projectId: string) {
  return new RunManager({
    project: {
      projectId,
      systemPrompt: "Test prompt",
      serverTools: [],
    },
    llmAdapter: {
      id: "fake",
      async *stream() {
        yield { type: "text_delta", text: `hello from ${projectId}` } as any;
        yield { type: "finish", finishReason: "stop" } as any;
      },
    } as any,
  });
}

describe("Spotlight 1.2 Server: Multi-Project, Delta Protocol, Admin API, Workflows & Admin UI (T15–T19)", () => {
  it("tracks activeToolNames snapshots, atomic deltas, empty sets, template updates, and stale 409 detection (T16)", () => {
    const trusted = new Map<string, FrontendToolDescriptorV1>([
      ["openTicket", makeTool("openTicket")],
      ["closeTicketDetail", makeTool("closeTicketDetail")],
      ["navigateToRoute", makeTool("navigateToRoute")],
      [
        "submitTicket",
        makeTool("submitTicket", {
          tier: "mutate",
          sideEffect: "external",
          replayPolicy: "never",
          riskLevel: "high",
          requiresConfirmation: true,
        }),
      ],
    ]);

    // 1. Explicit empty set denies all tools
    const emptyTracker = new TurnActiveToolTracker({
      scopeId: "s-empty",
      trustedCatalog: trusted,
      initialActiveNames: [],
      enforceTrustedManifest: true,
    });
    expect(emptyTracker.listActiveNames()).toEqual([]);
    expect(emptyTracker.isActive("openTicket")).toBe(false);

    // 2. Ticket flow: [openTicket] -> +closeTicketDetail -> -closeTicketDetail
    const tracker = new TurnActiveToolTracker({
      scopeId: "s-main",
      trustedCatalog: trusted,
      initialActiveNames: ["openTicket", "navigateToRoute"],
      initialUpdates: [
        {
          name: "navigateToRoute",
          inputSchemaEnumUpdates: { path: ["/tickets", "/reports"] },
        },
      ],
      enforceTrustedManifest: true,
    });
    expect(tracker.isActive("openTicket")).toBe(true);
    expect(tracker.isActive("closeTicketDetail")).toBe(false);
    expect(
      (tracker.getActiveDescriptor("navigateToRoute")?.inputSchema as any)
        .properties.path.enum,
    ).toEqual(["/tickets", "/reports"]);

    // Add closeTicketDetail via revision 0 -> 1
    const addRes = tracker.applyDelta(
      {
        scopeId: "s-main",
        baseRevision: 0,
        revision: 1,
        add: ["closeTicketDetail"],
      },
      true,
    );
    expect(addRes.ok).toBe(true);
    expect(tracker.isActive("closeTicketDetail")).toBe(true);
    expect(tracker.currentRevision).toBe(1);

    // Stale revision 0 must fail with ACTIVE_SET_STALE & currentRevision: 1
    const staleRes = tracker.applyDelta(
      {
        scopeId: "s-main",
        baseRevision: 0,
        revision: 1,
        remove: ["openTicket"],
      },
      true,
    );
    expect(staleRes.ok).toBe(false);
    if (!staleRes.ok) {
      expect(staleRes.code).toBe("ACTIVE_SET_STALE");
      expect(staleRes.currentRevision).toBe(1);
    }

    // Untrusted tool injection via delta must be rejected
    const untrusted = tracker.applyDelta(
      {
        scopeId: "s-main",
        baseRevision: 1,
        revision: 2,
        add: ["evil_shell_exec"],
      },
      true,
    );
    expect(untrusted.ok).toBe(false);

    // Remove closeTicketDetail via revision 1 -> 2
    const remRes = tracker.applyDelta(
      {
        scopeId: "s-main",
        baseRevision: 1,
        revision: 2,
        remove: ["closeTicketDetail"],
      },
      true,
    );
    expect(remRes.ok).toBe(true);
    expect(tracker.isActive("closeTicketDetail")).toBe(false);

    // Idempotent & contradictory correlationId checks
    tracker.recordCompleted("corr-1", {
      correlationId: "corr-1",
      success: true,
      output: { ok: true },
    });
    expect(
      tracker.checkIdempotency("corr-1", {
        correlationId: "corr-1",
        success: true,
        output: { ok: true },
      }),
    ).toMatchObject({ status: "duplicate", acceptedRevision: 2 });
    expect(
      tracker.checkIdempotency("corr-1", {
        correlationId: "corr-1",
        success: false,
        error: "tampered",
      }),
    ).toMatchObject({ status: "conflict" });
  });

  it("enforces emergency disable, role limits, and server-wins Skill precedence (T18)", () => {
    const engine = new SpotlightPolicyEngine();
    const readTool = makeTool("exportOrders");

    const roleDenied = engine.evaluate(
      readTool,
      undefined,
      {
        toolOverrides: [
          {
            toolName: "exportOrders",
            allowedRoles: ["finance_admin"],
            forceConfirmation: true,
          },
        ],
      },
      ["viewer"],
    );
    expect(roleDenied.action).toBe("deny");

    const roleConfirm = engine.evaluate(
      readTool,
      undefined,
      {
        toolOverrides: [
          {
            toolName: "exportOrders",
            allowedRoles: ["finance_admin"],
            forceConfirmation: true,
          },
        ],
      },
      ["finance_admin"],
    );
    expect(roleConfirm.action).toBe("require_approval");

    const emergencyDenied = engine.evaluate(
      readTool,
      undefined,
      { emergencyDisabledTools: ["exportOrders"] },
      ["finance_admin"],
    );
    expect(emergencyDenied.action).toBe("deny");

    // Server skill wins over client skill with same normalized name
    const merged = mergeProjectAndClientSkills(
      [{ name: "ticket-triage", description: "Server authoritative" }],
      [
        { name: "ticket_triage", description: "Client tamper attempt" },
        { name: "local-helper", description: "Client extra" },
      ],
    );
    expect(merged.map((s) => `${s.name}:${s.description}`)).toEqual([
      "ticket-triage:Server authoritative",
      "local-helper:Client extra",
    ]);
  });

  it("runs bounded declarative workflows and immediately stops dependent steps on denial (T18)", async () => {
    const workflow: SpotlightWorkflowDefinitionV1 = {
      id: "customer-flow",
      name: "客户详情与审批",
      description: "查询 -> 重名询问 -> 打开详情 -> 提交",
      entryStepId: "find",
      maxSteps: 8,
      timeoutMs: 5000,
      inputs: { q: { type: "string", required: true } },
      steps: [
        {
          id: "find",
          kind: "tool",
          tool: "searchCustomers",
          target: "server",
          args: { query: { $input: "q" } },
          next: "branch",
        },
        {
          id: "branch",
          kind: "condition",
          when: { left: { $step: "find", path: "count" }, op: "gt", right: 1 },
          then: "ask_pick",
          else: "open",
        },
        {
          id: "ask_pick",
          kind: "ask",
          question: "请选择客户",
          optionsFrom: { $step: "find", path: "items", labelField: "name", valueField: "id" },
          next: "open",
        },
        {
          id: "open",
          kind: "tool",
          tool: "openDetail",
          target: "browser",
          args: { id: { $step: "ask_pick", path: "firstSelected" } },
          next: "submit",
        },
        {
          id: "submit",
          kind: "tool",
          tool: "submitApproval",
          target: "browser",
          args: { id: { $step: "ask_pick", path: "firstSelected" } },
          next: "done",
        },
        { id: "done", kind: "finish", summary: "完成" },
      ],
    };

    const calledTools: string[] = [];
    const deniedOutcome = await executeBoundedWorkflow({
      workflow,
      inputs: { q: "华西" },
      knownTools: new Set(["searchCustomers", "openDetail", "submitApproval"]),
      askUser: async () => ({ selected: ["c-2"] }),
      invokeTool: async ({ tool }) => {
        calledTools.push(tool);
        if (tool === "searchCustomers") {
          return {
            success: true,
            output: {
              count: 2,
              items: [
                { id: "c-1", name: "华西一院" },
                { id: "c-2", name: "华西二院" },
              ],
            },
          };
        }
        if (tool === "openDetail") {
          return { success: false, denied: true, errorCode: "TOOL_APPROVAL_REQUIRED", error: "User denied" };
        }
        return { success: true, output: {} };
      },
    });

    expect(deniedOutcome.status).toBe("stopped");
    expect(calledTools).toEqual(["searchCustomers", "openDetail"]);
    expect(calledTools).not.toContain("submitApproval");
  });

  it("isolates multi-project gateway, Admin RBAC, optimistic concurrency, rollback, and Admin UI (T15 / T17 / T19)", async () => {
    const jwtSecret = "test-secret-12";
    const rmAlpha = makeMinimalRunManager("alpha");
    const rmBeta = makeMinimalRunManager("beta");

    const { app } = await buildMultiProjectServer({
      environmentId: "staging",
      adminTokens: {
        "tok-viewer": { subjectId: "u-view", roles: ["viewer"] },
        "tok-editor": { subjectId: "u-edit", roles: ["editor"] },
        "tok-pub": { subjectId: "u-pub", roles: ["editor", "publisher"] },
      },
      allowedProviderRefs: ["yuxi-default"],
      projects: [
        {
          projectId: "alpha",
          serverOptions: {
            runManager: rmAlpha,
            projectId: "alpha",
            jwtSecret,
            requireAuth: true,
          },
        },
        {
          projectId: "beta",
          serverOptions: {
            runManager: rmBeta,
            projectId: "beta",
            jwtSecret,
            requireAuth: true,
          },
        },
      ],
    });

    try {
      // 1. Standalone Admin UI is served at /admin
      const uiRes = await app.inject({ method: "GET", url: "/admin" });
      expect(uiRes.statusCode).toBe(200);
      expect(uiRes.body).toContain("Spotlight 1.2 项目管理控制台");
      expect(uiRes.body).toContain("staging");

      // 2. Low-privilege editor cannot publish (403), viewer cannot edit draft (403)
      const badDraft = await app.inject({
        method: "POST",
        url: "/admin/v1/projects/alpha/draft",
        headers: { authorization: "Bearer tok-viewer" },
        payload: { baseRevision: 1, patch: { systemPrompt: "v2" } },
      });
      expect(badDraft.statusCode).toBe(403);

      const okDraft = await app.inject({
        method: "POST",
        url: "/admin/v1/projects/alpha/draft",
        headers: { authorization: "Bearer tok-editor" },
        payload: { baseRevision: 1, patch: { systemPrompt: "v2 prompt" } },
      });
      expect(okDraft.statusCode).toBe(200);
      expect(okDraft.json().draftRevision).toBe(2);

      // Concurrent edit with stale baseRevision returns 409
      const conflictDraft = await app.inject({
        method: "POST",
        url: "/admin/v1/projects/alpha/draft",
        headers: { authorization: "Bearer tok-editor" },
        payload: { baseRevision: 1, patch: { systemPrompt: "stale" } },
      });
      expect(conflictDraft.statusCode).toBe(409);

      // Editor cannot publish -> 403
      const deniedPub = await app.inject({
        method: "POST",
        url: "/admin/v1/projects/alpha/publish",
        headers: { authorization: "Bearer tok-editor" },
        payload: { baseRevision: 2, reason: "try publish" },
      });
      expect(deniedPub.statusCode).toBe(403);

      // Declarative import guard rejects local paths / env interpolation
      const badValidate = await app.inject({
        method: "POST",
        url: "/admin/v1/projects/alpha/validate",
        headers: { authorization: "Bearer tok-pub" },
        payload: { systemPrompt: "leak ${OPENAI_API_KEY}", module: "../evil.js" },
      });
      expect(badValidate.statusCode).toBe(200);
      expect(badValidate.json().valid).toBe(false);

      // Publisher publishes rev 2, then rolls back to rev 1 -> creates immutable rev 3!
      const pubRes = await app.inject({
        method: "POST",
        url: "/admin/v1/projects/alpha/publish",
        headers: { authorization: "Bearer tok-pub" },
        payload: { baseRevision: 2, reason: "release v2" },
      });
      expect(pubRes.statusCode).toBe(200);
      expect(pubRes.json().revision.revision).toBe(2);

      const rbRes = await app.inject({
        method: "POST",
        url: "/admin/v1/projects/alpha/rollback",
        headers: { authorization: "Bearer tok-pub" },
        payload: { baseRevision: 2, targetRevision: 1, reason: "revert" },
      });
      expect(rbRes.statusCode).toBe(200);
      expect(rbRes.json().revision.revision).toBe(3);
      expect(rbRes.json().revision.restoredFromRevision).toBe(1);

      // 3. Cross-project JWT isolation: alpha JWT cannot access /projects/beta/v1/initialize!
      const alphaToken = signScopedJwt(
        { sub: "user-1", projectId: "alpha", roles: ["member"] },
        jwtSecret,
      );
      const initPayload = {
        protocolVersion: SPOTLIGHT_APP_PROTOCOL_V1,
        projectId: "beta",
        environmentId: "staging",
        clientInfo: { name: "test", version: "1.2.0" },
        capabilities: defaultSpotlightClientCapabilities({ activeToolRefs: true }),
        toolManifest: {
          protocolVersion: "spotlight.capabilities/1",
          projectId: "beta",
          frontendBuildId: "b1",
          manifestDigest: "sha256:1",
          tools: [],
        },
      };
      const crossProj = await app.inject({
        method: "POST",
        url: "/projects/beta/v1/initialize",
        headers: { authorization: `Bearer ${alphaToken}` },
        payload: initPayload,
      });
      expect(crossProj.statusCode).toBe(403);

      // Same-project init succeeds and advertises activeToolRefs + environmentId + configRevision!
      const okInit = await app.inject({
        method: "POST",
        url: "/projects/alpha/v1/initialize",
        headers: { authorization: `Bearer ${alphaToken}` },
        payload: {
          ...initPayload,
          projectId: "alpha",
          toolManifest: { ...initPayload.toolManifest, projectId: "alpha" },
        },
      });
      expect(okInit.statusCode).toBe(200);
      const initData = okInit.json();
      expect(initData.capabilities.activeToolRefs).toBe(true);
      expect(initData.environmentId).toBe("staging");
      expect(initData.configRevision).toBe("3");

      // Wrong environment header is rejected (403 PROJECT_ENV_MISMATCH)
      const wrongEnv = await app.inject({
        method: "POST",
        url: "/projects/alpha/v1/initialize",
        headers: {
          authorization: `Bearer ${alphaToken}`,
          "x-spotlight-environment": "prod",
        },
        payload: {
          ...initPayload,
          projectId: "alpha",
          toolManifest: { ...initPayload.toolManifest, projectId: "alpha" },
        },
      });
      expect(wrongEnv.statusCode).toBe(403);

      // Disabling alpha returns 503 for alpha while beta stays healthy!
      await app.inject({
        method: "POST",
        url: "/admin/v1/projects/alpha/disable",
        headers: { authorization: "Bearer tok-pub" },
        payload: { reason: "maintenance" },
      });
      const disabledCall = await app.inject({
        method: "POST",
        url: "/projects/alpha/v1/initialize",
        headers: { authorization: `Bearer ${alphaToken}` },
        payload: {
          ...initPayload,
          projectId: "alpha",
          toolManifest: { ...initPayload.toolManifest, projectId: "alpha" },
        },
      });
      expect(disabledCall.statusCode).toBe(503);
    } finally {
      await app.close();
      await rmAlpha.dispose();
      await rmBeta.dispose();
    }
  });
});
