// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import React, { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeScopedSpotlightTool } from "../src/core.js";
import {
  SpotlightProvider,
  useSpotlight,
  useSpotlightController,
  useSpotlightReady,
  useSpotlightResource,
} from "../src/react/index.js";
import {
  antDesignAdapter,
  mountSpotlight,
  semanticHtmlAdapter,
} from "../src/vanilla/index.js";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe("Spotlight 1.2 Multi-Framework Adapters, On-Demand UI & DOM Semantics (T03 / T11 / T12 / T13)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("keeps @inupedia/spotlight/core free of Vue, React, Pinia, YAML, and Node imports (T03)", () => {
    const coreDist = readFileSync(
      resolve(__dirname, "../dist/core.js"),
      "utf8",
    );
    expect(coreDist).not.toMatch(/from\s+["'](vue|react|pinia|yaml|node:)/u);
    const clientCoreDist = readFileSync(
      resolve(__dirname, "../../spotlight-client/dist/core.js"),
      "utf8",
    );
    expect(clientCoreDist).not.toMatch(/from\s+["'](vue|react|pinia|yaml|node:)/u);
  });

  it("mounts Vanilla JS on-demand UI lazily, isolates dual instances, and leaves zero DOM/listeners on dispose (T11 / T12)", async () => {
    const rootA = document.createElement("div");
    rootA.innerHTML = `
      <div role="tablist">
        <button role="tab" aria-selected="true">待办</button>
        <button role="tab">已办</button>
      </div>
      <table>
        <thead><tr><th>工单号</th><th>标题</th><th>操作</th></tr></thead>
        <tbody>
          <tr>
            <td>TK-1</td>
            <td>研发部待办</td>
            <td>
              <button type="button" class="open-btn">查看详情</button>
              <button type="submit" class="submit-btn">提交审核</button>
            </td>
          </tr>
        </tbody>
      </table>
    `;
    const rootB = document.createElement("div");
    rootB.innerHTML = `<button type="button">B</button>`;
    document.body.append(rootA, rootB);

    const openSpy = vi.fn();
    const submitSpy = vi.fn();
    rootA.querySelector(".open-btn")!.addEventListener("click", openSpy);
    rootA.querySelector(".submit-btn")!.addEventListener("click", submitSpy);

    const instA = mountSpotlight({
      root: rootA,
      projectId: "tickets-a",
      serverUrl: "/spotlight-api",
      activation: "on-demand",
    });
    const instB = mountSpotlight({
      root: rootB,
      projectId: "tickets-b",
      serverUrl: "/spotlight-api",
      activation: "on-demand",
    });

    // On-demand activation: ZERO visual UI mounted at boot!
    expect(document.querySelectorAll("[data-spotlight-ui]").length).toBe(0);

    // Dual-instance isolation: register same tool name in A and B
    instA.register({
      openTicket: { description: "Open in A", handler: () => "A" },
    });
    instB.register({
      openTicket: { description: "Open in B", handler: () => "B" },
    });

    const resA = await executeScopedSpotlightTool({
      scope: instA.scope,
      configuredTools: [],
      toolName: "openTicket",
      input: {},
    });
    const resB = await executeScopedSpotlightTool({
      scope: instB.scope,
      configuredTools: [],
      toolName: "openTicket",
      input: {},
    });
    expect(resA.envelope.success && resA.envelope.data).toBe("A");
    expect(resB.envelope.success && resB.envelope.data).toBe("B");

    // Semantic HTML L1 adapter: safe row action clicks, gated submit is blocked!
    const safeClick = await executeScopedSpotlightTool({
      scope: instA.scope,
      configuredTools: [],
      toolName: "dom_table_row_action",
      input: { rowMatch: "研发部待办", actionLabel: "查看详情" },
    });
    expect(safeClick.envelope.success).toBe(true);
    expect(openSpy).toHaveBeenCalledTimes(1);

    const blockedSubmit = await executeScopedSpotlightTool({
      scope: instA.scope,
      configuredTools: [],
      toolName: "dom_table_row_action",
      input: { rowMatch: "研发部待办", actionLabel: "提交审核" },
    });
    expect(blockedSubmit.envelope.success).toBe(true);
    expect((blockedSubmit.envelope as any).data?.blockedGated).toBe(true);
    expect(submitSpy).not.toHaveBeenCalled();

    // Open UI on demand -> mounts Shadow DOM UI and preserves initial input
    await instA.open("打开研发部上周的待办工单");
    expect(instA.isOpen).toBe(true);
    expect(document.querySelectorAll("[data-spotlight-ui]").length).toBe(1);

    instA.close();
    expect(instA.isOpen).toBe(false);

    instA.dispose();
    instB.dispose();
    expect(document.querySelectorAll("[data-spotlight-ui]").length).toBe(0);
    expect(instA.isDisposed).toBe(true);
  });

  it("handles React 19 StrictMode remounts cleanly without duplicate registrations and supports Ant Design adapter (T11 / T13)", async () => {
    const container = document.createElement("div");
    container.innerHTML = "";
    document.body.appendChild(container);

    const antdRoot = document.createElement("div");
    antdRoot.innerHTML = `
      <div class="ant-tabs">
        <div class="ant-tabs-tab ant-tabs-tab-active">工单</div>
        <div class="ant-tabs-tab">工单</div>
        <div class="ant-tabs-tab">报表</div>
      </div>
      <div class="ant-table" aria-rowcount="120" data-virtual-start="0" data-virtual-end="20">
        <table>
          <thead><tr><th>编号</th><th>主题</th><th>操作</th></tr></thead>
          <tbody>
            <tr class="ant-table-row">
              <td>T-9</td>
              <td>研发部待办</td>
              <td>
                <button type="button" class="ant-btn">打开</button>
                <button type="button" class="ant-btn ant-btn-dangerous">删除</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    `;
    document.body.appendChild(antdRoot);

    let capturedCtrl: ReturnType<typeof useSpotlightController> | null = null;
    let triggerDetailReady: (() => void) | null = null;

    function TicketPage() {
      const [detailReady, setDetailReady] = useState(false);
      triggerDetailReady = () => setDetailReady(true);
      capturedCtrl = useSpotlightController();

      useSpotlightReady("detail", () => detailReady);
      useSpotlight(
        {
          openTicket: {
            description: "打开工单详情",
            params: { id: { type: "string", required: true } },
            handler: ({ id }: { id: string }) => ({ opened: id }),
          },
        },
        {
          effects: { openTicket: { waitFor: ["detail"], timeoutMs: 200 } },
        },
      );
      useSpotlight(
        {
          closeTicketDetail: {
            description: "关闭工单详情",
            handler: () => ({ closed: true }),
          },
        },
        { requiresReady: "detail" },
      );
      useSpotlightResource(
        "ticket",
        [{ id: "T-9", title: "研发部待办", active: true }],
        {
          description: "工单",
          key: "id",
          label: "title",
          available: (t) => t.active,
        },
      );
      return React.createElement("div", null, "Ticket Workspace");
    }

    const reactRoot = createRoot(container);
    await act(async () => {
      reactRoot.render(
        React.createElement(
          StrictMode,
          null,
          React.createElement(
            SpotlightProvider,
            {
              projectId: "react-tickets",
              root: antdRoot,
              activation: "on-demand",
              adapters: [antDesignAdapter({ root: antdRoot, onlyWhenPresent: true })],
            },
            React.createElement(TicketPage),
          ),
        ),
      );
    });

    expect(capturedCtrl).not.toBeNull();
    const activeBefore = capturedCtrl!.scope
      .collectActiveToolDescriptors([])
      .map((t) => t.name);
    // StrictMode ran mount -> unmount -> remount: tools must exist once, and closeTicketDetail must wait for 'detail'
    expect(activeBefore).toContain("openTicket");
    expect(activeBefore).toContain("ticket_search");
    expect(activeBefore).toContain("antd_inspect_page");
    expect(activeBefore).not.toContain("closeTicketDetail");
    expect(activeBefore.filter((n) => n === "openTicket").length).toBe(1);

    // Duplicate tab label must request disambiguation instead of blind click!
    const ambTab = await executeScopedSpotlightTool({
      scope: capturedCtrl!.scope,
      configuredTools: [],
      toolName: "antd_switch_tab",
      input: { label: "工单" },
    });
    expect((ambTab.envelope as any).data?.code).toBe("TAB_AMBIGUOUS");

    // Ant Design dangerous row button must be blocked
    const blockedDanger = await executeScopedSpotlightTool({
      scope: capturedCtrl!.scope,
      configuredTools: [],
      toolName: "antd_table_row_action",
      input: { rowMatch: "研发部待办", actionLabel: "删除" },
    });
    expect((blockedDanger.envelope as any).data?.blockedGated).toBe(true);

    // Virtual table inspect reports virtualRange
    const inspected = await executeScopedSpotlightTool({
      scope: capturedCtrl!.scope,
      configuredTools: [],
      toolName: "antd_inspect_page",
      input: {},
    });
    expect((inspected.envelope as any).data?.tables?.[0]?.virtualRange).toEqual({
      start: 0,
      end: 20,
      total: 120,
    });

    // Flip detail ready -> closeTicketDetail unlocks immediately
    await act(async () => {
      triggerDetailReady?.();
    });
    const activeAfter = capturedCtrl!.scope
      .collectActiveToolDescriptors([])
      .map((t) => t.name);
    expect(activeAfter).toContain("closeTicketDetail");

    await act(async () => {
      reactRoot.unmount();
    });
    // All component tools and provider adapters are cleanly unregistered on unmount
    expect(capturedCtrl!.scope.collectActiveToolDescriptors([])).toEqual([]);
    capturedCtrl!.dispose();
    expect(capturedCtrl!.isDisposed).toBe(true);
  });
});
