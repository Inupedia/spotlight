import { describe, expect, it } from "vitest";
import type { FrontendToolDescriptorV1 } from "@inupedia/spotlight-protocol";
import {
  assertRegisterableClientTools,
  assertServerToolMetadata,
  isDispatchableClientTool,
  isMemoryReadEnabled,
  UnsupportedToolTierError,
} from "../src/index.js";

const uiTool: FrontendToolDescriptorV1 = {
  name: "panel.playVideoMonitoringFullscreenByName",
  version: "1.0.0",
  description: "按名称打开视频监控",
  inputSchema: { type: "object", properties: {} },
  sideEffect: "ui",
  replayPolicy: "never",
  riskLevel: "low",
};

const unconfirmedMutation: FrontendToolDescriptorV1 = {
  ...uiTool,
  name: "deleteProjectRecord",
  sideEffect: "external",
  replayPolicy: "never",
  riskLevel: "high",
  requiresConfirmation: false,
};

const confirmedMutation: FrontendToolDescriptorV1 = {
  ...unconfirmedMutation,
  requiresConfirmation: true,
};

describe("capability safety gates", () => {
  it("accepts UI and confirmed external mutations while rejecting unconfirmed external mutations", () => {
    expect(isDispatchableClientTool(uiTool)).toBe(true);
    expect(isDispatchableClientTool(confirmedMutation)).toBe(true);
    expect(isDispatchableClientTool(unconfirmedMutation)).toBe(false);

    expect(() =>
      assertRegisterableClientTools([uiTool, confirmedMutation]),
    ).not.toThrow();
    expect(() =>
      assertRegisterableClientTools([unconfirmedMutation]),
    ).toThrow(UnsupportedToolTierError);
  });

  it("validates server tool metadata declarations", () => {
    expect(() =>
      assertServerToolMetadata({
        name: "queryProgress",
        metadata: { domain: "project", effect: "read", risk: "low" },
      }),
    ).not.toThrow();
    expect(() =>
      assertServerToolMetadata({
        name: "badTool",
        metadata: { domain: "shell", effect: "write", risk: "high" },
      }),
    ).toThrow(/Server tool badTool/);
  });

  it("honors the Spotlight memory toggle and refresh override", () => {
    expect(isMemoryReadEnabled({ userQuestion: "介绍项目" })).toBe(true);
    expect(
      isMemoryReadEnabled({
        userQuestion: "介绍项目",
        sessionState: { memoryEnabled: false },
      }),
    ).toBe(false);
    expect(
      isMemoryReadEnabled({
        userQuestion: "介绍项目",
        memoryRefreshRequested: true,
      }),
    ).toBe(false);
  });
});
