import { describe, expect, it } from "vitest";
import type { FrontendToolDescriptorV1 } from "@inupedia/spotlight-protocol";
import { prepareRunSkills, toDshSkillName } from "../src/index.js";

const tools: FrontendToolDescriptorV1[] = [
  {
    name: "playVideoFullscreen",
    version: "1.0.0",
    description: "播放指定监控",
    inputSchema: { type: "object", properties: {} },
    sideEffect: "ui",
    replayPolicy: "never",
    riskLevel: "low",
  },
  {
    name: "startTunnelPatrol",
    version: "1.0.0",
    description: "开始洞内巡检",
    inputSchema: { type: "object", properties: {} },
    sideEffect: "ui",
    replayPolicy: "never",
    riskLevel: "low",
  },
];

describe("consumer Skills & DSH kebab-case adapter", () => {
  it("keeps instructions and filters allowed tools against registered tools", () => {
    const skills = prepareRunSkills(
      [
        {
          name: "skill.monitoring",
          displayName: "现场监控",
          description: "处理视频操作",
          allowedTools: [
            "playVideoFullscreen",
            "ask_user_question",
            "server.admin.deleteAll",
          ],
          capabilityExamples: ["打开钢筋棚监控"],
          toolExamples: [
            { example: "播放钢筋棚", toolName: "playVideoFullscreen" },
            { example: "越权", toolName: "server.admin.deleteAll" },
          ],
          skillInstructionBody: "指定点位时播放对应通道。",
        },
      ],
      tools,
    );

    expect(skills[0]).toMatchObject({
      allowedTools: ["playVideoFullscreen", "ask_user_question"],
      skillInstructionBody: "指定点位时播放对应通道。",
      toolExamples: [
        { example: "播放钢筋棚", toolName: "playVideoFullscreen" },
      ],
    });
  });

  it("normalizes legacy dotted Spotlight skill names into DSH kebab-case grammar", () => {
    expect(toDshSkillName("skill.layer.control")).toBe("layer-control");
    expect(toDshSkillName("skill.tunnel.erlangshan2")).toBe(
      "tunnel-erlangshan2",
    );
    expect(toDshSkillName("monitoring_sop")).toBe("monitoring-sop");
  });
});
