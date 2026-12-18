import { FakeToolCallingModel } from "langchain";
import {
  applyToolInputCompletenessFence,
  LangChainIntentRouter,
} from "../src/router.js";
import { normalizeClientToolInputDetailed } from "../src/tools.js";

const readOnlyVideoTool = {
  name: "getVideoInfo",
  version: "1.0.0",
  description: "查询摄像头覆盖场景",
  inputSchema: { type: "object", properties: {} },
  sideEffect: "none" as const,
  replayPolicy: "safe" as const,
  riskLevel: "low" as const,
};

const monitoringSkill = {
  name: "skill.monitoring",
  displayName: "现场监控",
  description: "查询摄像头数量、在线状态和覆盖场景，并打开或关闭监控画面。",
  whenToUse:
    "用户询问摄像头有哪些、数量、在线状态、覆盖哪些场景或气体监测，或要求打开、播放、关闭监控画面。",
  allowedTools: ["getVideoInfo", "openVideoMonitoring"],
  responseStrategy: "tool_answer" as const,
  capabilityExamples: ["摄像头具体涉及了哪些场景", "目前有哪些摄像头"],
};

const knowledgeSkill = {
  name: "skill.knowledge",
  displayName: "项目知识问答",
  description: "使用知识库回答项目介绍、概念解释与公开信息问题。",
  whenToUse:
    "用户询问项目是什么、工程介绍、模块含义、具体事实、公开资料，且没有要求操作当前页面。",
  responseStrategy: "direct_answer" as const,
};

describe("LangChain intent router", () => {
  it("drops null optional client-tool fields before schema validation", () => {
    const playVideoTool = {
      name: "playVideoFullscreen",
      version: "1.0.0",
      description: "按通道 ID 或名称播放视频",
      inputSchema: {
        type: "object" as const,
        properties: {
          videoChannelId: { type: "string" },
          name: { type: "string" },
        },
        additionalProperties: false,
      },
      sideEffect: "ui" as const,
      replayPolicy: "never" as const,
      riskLevel: "low" as const,
    };
    const decision = applyToolInputCompletenessFence(
      {
        route: "action",
        confidence: 1,
        reason: "monitoring target",
        requestedToolNames: [playVideoTool.name],
        explicitActionEvidence: "查看",
        requestedToolInput: {
          videoChannelId: null,
          name: "钢筋棚加工区2",
          invented: null,
        },
      },
      [playVideoTool],
    );

    expect(decision.route).toBe("action");
    expect(decision.requestedToolInput).toEqual({ name: "钢筋棚加工区2" });
    expect(decision.toolInputNormalization).toEqual([
      { path: "$.videoChannelId", reason: "optional_null" },
      { path: "$.invented", reason: "unknown_property" },
    ]);
  });

  it("recursively normalizes nested client-tool input and reports what changed", () => {
    const descriptor = {
      name: "openAsset",
      version: "1.0.0",
      description: "打开资产",
      inputSchema: {
        type: "object" as const,
        properties: {
          target: {
            type: "object",
            properties: {
              name: { type: "string" },
              floor: { type: "string" },
              nullableNote: { type: ["string", "null"] },
            },
            required: ["name"],
            additionalProperties: false,
          },
        },
        required: ["target"],
        additionalProperties: false,
      },
      sideEffect: "ui" as const,
      replayPolicy: "never" as const,
      riskLevel: "low" as const,
    };

    const result = normalizeClientToolInputDetailed(descriptor, {
      target: {
        name: "泸定取水口",
        floor: null,
        nullableNote: null,
        invented: "模型臆造",
      },
      unexpected: true,
    });

    expect(result.input).toEqual({
      target: { name: "泸定取水口", nullableNote: null },
    });
    expect(result.removed).toEqual([
      { path: "$.target.floor", reason: "optional_null" },
      { path: "$.target.invented", reason: "unknown_property" },
      { path: "$.unexpected", reason: "unknown_property" },
    ]);
  });

  it("routes informational questions to knowledge when no consumer skills are registered", async () => {
    const model = new FakeToolCallingModel({
      structuredResponse: {
        route: "action",
        confidence: 1,
        reason: "wrong",
        requestedToolNames: ["startTunnelPatrol"],
      },
    });
    const router = new LangChainIntentRouter(model);
    const decision = await router.route("介绍下引大济岷", []);
    expect(decision.route).toBe("knowledge");
    expect(decision.requestedToolNames).toEqual([]);
    expect(decision.knowledgeSource).toBe("knowledge");
  });

  it.each([
    "返回项目主场景",
    "查看水工建筑物中场景",
    "切换主场景到工程总览",
    "进入二郎山二号支洞巡检",
  ])(
    "routes an explicit action without asking the model to preselect a tool: %s",
    async (question) => {
      const model = new FakeToolCallingModel({
        structuredResponse: {
          route: "clarify",
          confidence: 0,
          reason: "unstable model output",
          requestedToolNames: [],
        },
      });
      const router = new LangChainIntentRouter(model);
      const decision = await router.route(question, []);
      expect(decision.route).toBe("action");
      expect(decision.confidence).toBe(1);
      expect(decision.requestedToolNames).toEqual([]);
      expect(decision.explicitActionEvidence).not.toBeNull();
      expect(model.index).toBe(0);
    },
  );

  it("routes monitoring list questions semantically via the skill catalog", async () => {
    const model = new FakeToolCallingModel({
      structuredResponse: {
        route: "action",
        matchedSkillNames: ["skill.monitoring"],
        requestedToolNames: ["getVideoInfo"],
        confidence: 0.95,
        reason: "Monitoring list query matches tool_answer skill.",
      },
    });
    const router = new LangChainIntentRouter(model);
    const decision = await router.route(
      "目前有哪些监控",
      [readOnlyVideoTool],
      [monitoringSkill],
    );

    expect(decision.route).toBe("action");
    expect(decision.requestedToolNames).toEqual(["getVideoInfo"]);
    expect(decision.matchedSkillNames).toEqual(["skill.monitoring"]);
    expect(decision.explicitActionEvidence).toBe("skill:skill.monitoring");
  });

  it("routes project introductions to skill.knowledge instead of action skills", async () => {
    const model = new FakeToolCallingModel({
      structuredResponse: {
        route: "knowledge",
        matchedSkillNames: ["skill.knowledge"],
        requestedToolNames: [],
        confidence: 0.98,
        reason: "Project introduction belongs to knowledge skill.",
      },
    });
    const router = new LangChainIntentRouter(model);
    const decision = await router.route(
      "介绍下引大济岷",
      [readOnlyVideoTool],
      [
        knowledgeSkill,
        {
          ...monitoringSkill,
          capabilityExamples: ["介绍下引大济岷"],
        },
      ],
    );

    expect(decision.route).toBe("knowledge");
    expect(decision.matchedSkillNames).toEqual(["skill.knowledge"]);
    expect(decision.requestedToolNames).toEqual([]);
  });

  it("uses structured output to narrow a multi-tool Skill to one registered tool", async () => {
    const model = new FakeToolCallingModel({
      structuredResponse: {
        route: "action",
        matchedSkillNames: ["skill.progress.filters"],
        requestedToolNames: ["selectQualityYear"],
        toolInput: { year: "2024" },
        confidence: 1,
        reason: "Quality year filter",
      },
    });
    const router = new LangChainIntentRouter(model);
    const tool = (name: string, description: string) => ({
      name,
      version: "1.0.0",
      description,
      inputSchema: { type: "object" as const, properties: {} },
      sideEffect: "ui" as const,
      replayPolicy: "never" as const,
      riskLevel: "low" as const,
    });
    const decision = await router.route(
      "查看2024年质量数据",
      [
        tool("selectQualitySegment", "切换质量标段"),
        tool("selectQualityYear", "切换质量年份"),
      ],
      [
        {
          name: "skill.progress.filters",
          description: "质量筛选",
          allowedTools: ["selectQualitySegment", "selectQualityYear"],
          responseStrategy: "tool_answer",
          capabilityExamples: ["查看2024年质量数据"],
        },
      ],
    );

    expect(decision.route).toBe("action");
    expect(decision.requestedToolNames).toEqual(["selectQualityYear"]);
    expect(decision.requestedToolInput).toEqual({ year: "2024" });
    expect(decision.matchedSkillNames).toEqual(["skill.progress.filters"]);
  });

  it("routes an exact consumer tool example deterministically and extracts enum input", async () => {
    const model = new FakeToolCallingModel({
      structuredResponse: {
        route: "clarify",
        matchedSkillNames: [],
        requestedToolNames: [],
        confidence: 1,
        reason: "This response must not override an exact tool example.",
      },
    });
    const router = new LangChainIntentRouter(model);
    const decision = await router.route(
      "查看 2024 年质量数据",
      [
        {
          name: "selectQualityYear",
          version: "1.0.0",
          description: "切换质量年份",
          inputSchema: {
            type: "object",
            properties: {
              year: { type: "string", enum: ["2023", "2024", "2025"] },
            },
            required: ["year"],
            additionalProperties: false,
          },
          sideEffect: "ui",
          replayPolicy: "never",
          riskLevel: "low",
        },
      ],
      [
        {
          name: "skill.progress.filters",
          description: "质量筛选",
          allowedTools: ["selectQualityYear"],
          responseStrategy: "tool_answer",
          toolExamples: [
            {
              example: "查看2024年质量数据",
              toolName: "selectQualityYear",
            },
          ],
        },
      ],
    );

    expect(decision).toMatchObject({
      route: "action",
      requestedToolNames: ["selectQualityYear"],
      requestedToolInput: { year: "2024" },
      matchedSkillNames: ["skill.progress.filters"],
      confidence: 1,
    });
  });

  it("keeps exact tool selection while using structured extraction for required free-form input", async () => {
    const model = new FakeToolCallingModel({
      structuredResponse: {
        toolName: "openPersonDetail",
        toolInput: { name: "张三" },
      },
    });
    const router = new LangChainIntentRouter(model);
    const decision = await router.route(
      "打开张三的人员详情",
      [
        {
          name: "openPersonDetail",
          version: "1.0.0",
          description: "打开人员详情",
          inputSchema: {
            type: "object",
            properties: { name: { type: "string" } },
            required: ["name"],
            additionalProperties: false,
          },
          sideEffect: "ui",
          replayPolicy: "never",
          riskLevel: "low",
        },
        {
          name: "closePersonDetail",
          version: "1.0.0",
          description: "关闭人员详情",
          inputSchema: { type: "object", properties: {} },
          sideEffect: "ui",
          replayPolicy: "never",
          riskLevel: "low",
        },
      ],
      [
        {
          name: "skill.onsite",
          description: "人员详情操作",
          allowedTools: ["openPersonDetail", "closePersonDetail"],
          responseStrategy: "tool_answer",
          toolExamples: [
            {
              example: "打开张三的人员详情",
              toolName: "openPersonDetail",
            },
          ],
        },
      ],
    );

    expect(decision).toMatchObject({
      route: "action",
      requestedToolNames: ["openPersonDetail"],
      requestedToolInput: { name: "张三" },
      matchedSkillNames: ["skill.onsite"],
    });
  });

  it("copies an exact resource target into the required query without a model guess", async () => {
    const router = new LangChainIntentRouter(new FakeToolCallingModel());
    const decision = await router.route(
      "我想看一下钢筋棚加工区2",
      [
        {
          name: "playVideoFullscreen",
          namespace: "video",
          version: "1.0.0",
          description: "播放指定视频资源",
          inputSchema: {
            type: "object",
            properties: { query: { type: "string", minLength: 1 } },
            required: ["query"],
            additionalProperties: false,
          },
          resource: {
            namespace: "video",
            operation: "action",
            action: "play",
            inputKey: "query",
          },
          sideEffect: "ui",
          replayPolicy: "safe",
          riskLevel: "low",
        },
      ],
      [
        {
          name: "skill.monitoring",
          description: "现场监控",
          allowedTools: ["playVideoFullscreen"],
          responseStrategy: "tool_answer",
          toolExamples: [
            {
              example: "我想看一下钢筋棚加工区2",
              toolName: "playVideoFullscreen",
            },
          ],
        },
      ],
    );

    expect(decision).toMatchObject({
      route: "action",
      requestedToolNames: ["playVideoFullscreen"],
      requestedToolInput: { query: "钢筋棚加工区2" },
    });
  });

  it("routes the new Spotlight camera example with its target query", async () => {
    const router = new LangChainIntentRouter(new FakeToolCallingModel());
    const decision = await router.route(
      "打开二郎山隧洞1#施工支洞便道_1",
      [
        {
          name: "video_search",
          namespace: "video",
          version: "1.0.0",
          description: "Search 现场视频监控通道及其配置可用性.",
          inputSchema: { type: "object", properties: {} },
          sideEffect: "none",
          replayPolicy: "safe",
          riskLevel: "low",
          resource: { namespace: "video", operation: "search", inputKey: "query" },
        },
        {
          name: "playVideoFullscreen",
          namespace: "video",
          version: "1.0.0",
          description: "播放用户指定的视频监控",
          inputSchema: {
            type: "object",
            properties: { query: { type: "string", minLength: 1 } },
            required: ["query"],
            additionalProperties: false,
          },
          resource: {
            namespace: "video",
            operation: "action",
            action: "play",
            inputKey: "query",
          },
          sideEffect: "ui",
          replayPolicy: "safe",
          riskLevel: "low",
        },
      ],
      [
        {
          name: "skill.monitoring",
          description: "现场监控",
          allowedTools: ["video_search", "playVideoFullscreen"],
          responseStrategy: "tool_answer",
          toolExamples: [
            {
              example: "打开二郎山隧洞1#施工支洞便道_1",
              toolName: "playVideoFullscreen",
            },
          ],
        },
      ],
    );

    expect(decision).toMatchObject({
      route: "action",
      requestedToolNames: ["playVideoFullscreen"],
      requestedToolInput: { query: "二郎山隧洞1#施工支洞便道_1" },
    });
  });

  it("fills a resource action query on a model-selected Skill route", async () => {
    const model = new FakeToolCallingModel({
      structuredResponse: {
        route: "action",
        matchedSkillNames: ["skill.monitoring"],
        requestedToolNames: ["playVideoFullscreen"],
        toolInput: {},
        confidence: 0.99,
        reason: "The user explicitly requested playback.",
      },
    });
    const router = new LangChainIntentRouter(model);
    const decision = await router.route(
      "播放二郎山隧洞1#施工支洞便道_1",
      [
        {
          name: "playVideoFullscreen",
          namespace: "video",
          version: "1.0.0",
          description: "播放用户指定的视频监控",
          inputSchema: {
            type: "object",
            properties: { query: { type: "string", minLength: 1 } },
            required: ["query"],
            additionalProperties: false,
          },
          resource: {
            namespace: "video",
            operation: "action",
            action: "play",
            inputKey: "query",
          },
          sideEffect: "ui",
          replayPolicy: "safe",
          riskLevel: "low",
        },
      ],
      [
        {
          name: "skill.monitoring",
          description: "现场监控",
          allowedTools: ["playVideoFullscreen"],
          responseStrategy: "tool_answer",
        },
      ],
    );

    expect(decision).toMatchObject({
      route: "action",
      requestedToolNames: ["playVideoFullscreen"],
      requestedToolInput: { query: "二郎山隧洞1#施工支洞便道_1" },
    });
  });

  it("infers a read-only tool when the skill route omits requestedToolNames", async () => {
    const model = new FakeToolCallingModel({
      structuredResponse: {
        route: "action",
        matchedSkillNames: ["skill.monitoring"],
        requestedToolNames: [],
        confidence: 0.92,
        reason: "Monitoring list query",
      },
    });
    const router = new LangChainIntentRouter(model);
    const decision = await router.route(
      "摄像头具体涉及了哪些场景",
      [readOnlyVideoTool],
      [monitoringSkill],
    );

    expect(decision.route).toBe("action");
    expect(decision.requestedToolNames).toEqual(["getVideoInfo"]);
  });

  it("keeps exact setEcologyLayersAllVisibility and startTunnelSegmentRoam instead of hijacking to sibling focus/enter tools", async () => {
    const ecologyModel = new FakeToolCallingModel({
      structuredResponse: {
        toolName: "setEcologyLayersAllVisibility",
        toolInput: { visible: true },
      },
    });
    const ecologyRouter = new LangChainIntentRouter(ecologyModel);
    const ecologyDecision = await ecologyRouter.route(
      "显示全部生态敏感区",
      [
        {
          name: "setEcologyLayersAllVisibility",
          version: "1.0.0",
          description: "一键显示或隐藏全部生态敏感区图层",
          inputSchema: {
            type: "object",
            properties: { visible: { type: "boolean" } },
            required: ["visible"],
            additionalProperties: false,
          },
          sideEffect: "ui",
          replayPolicy: "never",
          riskLevel: "low",
        },
        {
          name: "focusConstructionDept",
          version: "1.0.0",
          description: "显示施工项目部图层并飞向定位指定施工项目部",
          inputSchema: {
            type: "object",
            properties: { name: { type: "string" } },
            required: ["name"],
            additionalProperties: false,
          },
          sideEffect: "ui",
          replayPolicy: "never",
          riskLevel: "low",
        },
      ],
      [
        {
          name: "skill.layer.control",
          description: "图层与图例控制",
          allowedTools: [
            "setEcologyLayersAllVisibility",
            "focusConstructionDept",
          ],
          responseStrategy: "tool_answer",
          toolExamples: [
            {
              example: "显示全部生态敏感区",
              toolName: "setEcologyLayersAllVisibility",
            },
          ],
        },
      ],
    );

    expect(ecologyDecision).toMatchObject({
      route: "action",
      requestedToolNames: ["setEcologyLayersAllVisibility"],
      requestedToolInput: { visible: true },
      matchedSkillNames: ["skill.layer.control"],
    });

    const roamModel = new FakeToolCallingModel({
      structuredResponse: {
        toolName: "startTunnelSegmentRoam",
        toolInput: { segment: 1 },
      },
    });
    const roamRouter = new LangChainIntentRouter(roamModel);
    const roamDecision = await roamRouter.route(
      "播放隧洞第一段漫游",
      [
        {
          name: "enterMainTunnelRoam",
          version: "1.0.0",
          description: "打开隧洞全线三维漫游",
          inputSchema: {
            type: "object",
            properties: { fromLudingsIntake: { type: "boolean" } },
            additionalProperties: false,
          },
          sideEffect: "ui",
          replayPolicy: "never",
          riskLevel: "low",
        },
        {
          name: "startTunnelSegmentRoam",
          version: "1.0.0",
          description: "播放分段漫游",
          inputSchema: {
            type: "object",
            properties: { segment: { type: "integer", enum: [1, 2, 3] } },
            required: ["segment"],
            additionalProperties: false,
          },
          sideEffect: "ui",
          replayPolicy: "never",
          riskLevel: "low",
        },
      ],
      [
        {
          name: "skill.tunnel.roam",
          description: "二郎山隧洞全线漫游",
          allowedTools: ["enterMainTunnelRoam", "startTunnelSegmentRoam"],
          responseStrategy: "tool_answer",
          toolExamples: [
            {
              example: "播放隧洞第一段漫游",
              toolName: "startTunnelSegmentRoam",
            },
          ],
        },
      ],
    );

    expect(roamDecision).toMatchObject({
      route: "action",
      requestedToolNames: ["startTunnelSegmentRoam"],
      requestedToolInput: { segment: 1 },
      matchedSkillNames: ["skill.tunnel.roam"],
    });
  });

  it("extracts optional parameters for exact tool examples and keeps enum optional fields valid", async () => {
    const envModel = new FakeToolCallingModel({
      structuredResponse: {
        toolName: "adjustLudingEnvironment",
        toolInput: { hour: 17 },
      },
    });
    const envRouter = new LangChainIntentRouter(envModel);
    const envDecision = await envRouter.route(
      "把泸定实景太阳时间调到17点",
      [
        {
          name: "adjustLudingEnvironment",
          version: "1.0.0",
          description: "调整泸定实景环境参数",
          inputSchema: {
            type: "object",
            properties: { hour: { type: "number" } },
            additionalProperties: false,
          },
          sideEffect: "ui",
          replayPolicy: "never",
          riskLevel: "low",
        },
      ],
      [
        {
          name: "skill.luding.preview",
          description: "泸定三维实景",
          allowedTools: ["adjustLudingEnvironment"],
          responseStrategy: "tool_answer",
          toolExamples: [
            {
              example: "把泸定实景太阳时间调到17点",
              toolName: "adjustLudingEnvironment",
            },
          ],
        },
      ],
    );

    expect(envDecision).toMatchObject({
      route: "action",
      requestedToolNames: ["adjustLudingEnvironment"],
      requestedToolInput: { hour: 17 },
    });

    const companyModel = new FakeToolCallingModel({
      structuredResponse: {
        toolName: "openParticipantCompanyDetail",
        toolInput: {},
      },
    });
    const companyRouter = new LangChainIntentRouter(companyModel);
    const companyDecision = await companyRouter.route(
      "查看参建单位详情",
      [
        {
          name: "openParticipantCompanyDetail",
          version: "1.0.0",
          description: "打开参建单位详情弹窗",
          inputSchema: {
            type: "object",
            properties: {
              category: {
                type: "string",
                enum: ["total", "设计单位", "监理单位", "施工单位", "其他单位"],
              },
            },
            additionalProperties: false,
          },
          sideEffect: "ui",
          replayPolicy: "never",
          riskLevel: "low",
        },
      ],
      [
        {
          name: "skill.project.overview",
          description: "工程总览",
          allowedTools: ["openParticipantCompanyDetail"],
          responseStrategy: "tool_answer",
          toolExamples: [
            {
              example: "查看参建单位详情",
              toolName: "openParticipantCompanyDetail",
            },
          ],
        },
      ],
    );

    expect(companyDecision).toMatchObject({
      route: "action",
      requestedToolNames: ["openParticipantCompanyDetail"],
      requestedToolInput: {},
    });
  });

  it("lets a full-sentence exact tool example override a conflicting named-target catalog substring match", async () => {
    const model = new FakeToolCallingModel({
      structuredResponse: {
        toolName: "video_search",
        toolInput: { query: "钢筋棚加工区2" },
      },
    });
    const router = new LangChainIntentRouter(model, {
      namedTargetCatalogs: [
        {
          skillName: "skill.monitoring",
          toolName: "playVideoFullscreen",
          inputKey: "query",
          targets: [
            {
              id: "v6",
              name: "钢筋棚加工区2",
              aliases: ["钢筋棚加工区2"],
            },
          ],
        },
      ],
    });
    const decision = await router.route(
      "我想看一下钢筋棚加工区2是否可播放",
      [
        {
          name: "video_search",
          namespace: "video",
          version: "1.0.0",
          description: "Search video channels and availability.",
          inputSchema: {
            type: "object",
            properties: { query: { type: "string" } },
            additionalProperties: false,
          },
          sideEffect: "none",
          replayPolicy: "safe",
          riskLevel: "low",
          resource: { namespace: "video", operation: "search", inputKey: "query" },
        },
        {
          name: "playVideoFullscreen",
          namespace: "video",
          version: "1.0.0",
          description: "播放用户指定的可用视频监控",
          inputSchema: {
            type: "object",
            properties: { query: { type: "string", minLength: 1 } },
            required: ["query"],
            additionalProperties: false,
          },
          sideEffect: "ui",
          replayPolicy: "safe",
          riskLevel: "low",
          resource: {
            namespace: "video",
            operation: "action",
            action: "play",
            inputKey: "query",
          },
        },
      ],
      [
        {
          name: "skill.monitoring",
          description: "现场监控",
          allowedTools: ["video_search", "playVideoFullscreen"],
          responseStrategy: "tool_answer",
          toolExamples: [
            {
              example: "我想看一下钢筋棚加工区2是否可播放",
              toolName: "video_search",
            },
          ],
        },
      ],
    );

    expect(decision).toMatchObject({
      route: "action",
      requestedToolNames: ["video_search"],
      requestedToolInput: { query: "钢筋棚加工区2" },
    });
  });
});
