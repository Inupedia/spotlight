import {
  buildSkillCatalog,
  enrichSkillToolRoute,
  extractMonitorTargetName,
  extractOpenTargetName,
  hasOpenTargetIntent,
  isSkillListQuery,
  routeViaNamedTargetCatalog,
  type SkillRouteResult,
} from "../src/skillIntentRouter.js";

const productSkill = {
  name: "skill.products",
  description: "商品浏览",
  allowedTools: ["getProductList", "openProduct"],
  responseStrategy: "tool_answer" as const,
};

const mediaSkill = {
  name: "skill.media",
  description: "媒体频道",
  allowedTools: ["getChannelList", "playChannel"],
  responseStrategy: "tool_answer" as const,
};

const cartSkill = {
  name: "skill.cart",
  description: "购物车",
  allowedTools: ["addToCart", "removeFromCart"],
  responseStrategy: "tool_answer" as const,
};

const reservationSkill = {
  name: "skill.reservations",
  description: "图书预约",
  allowedTools: ["getReservationList", "reserveBookByTitle"],
  responseStrategy: "tool_answer" as const,
};

const inventorySkill = {
  name: "skill.inventory",
  description: "库存查询",
  allowedTools: ["listInventory"],
  responseStrategy: "tool_answer" as const,
};

const clientTools = [
  {
    name: "getProductList",
    version: "1.0.0",
    description: "列出商品",
    inputSchema: { type: "object" },
    sideEffect: "none" as const,
    replayPolicy: "safe" as const,
    riskLevel: "low" as const,
  },
  {
    name: "openProduct",
    version: "1.0.0",
    description: "打开商品详情",
    inputSchema: {
      type: "object",
      properties: { productName: { type: "string" } },
      required: ["productName"],
    },
    sideEffect: "ui" as const,
    replayPolicy: "never" as const,
    riskLevel: "low" as const,
  },
  {
    name: "getChannelList",
    version: "1.0.0",
    description: "列出频道",
    inputSchema: { type: "object" },
    sideEffect: "none" as const,
    replayPolicy: "safe" as const,
    riskLevel: "low" as const,
  },
  {
    name: "playChannel",
    version: "1.0.0",
    description: "播放频道",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
    sideEffect: "ui" as const,
    replayPolicy: "never" as const,
    riskLevel: "low" as const,
  },
  {
    name: "addToCart",
    version: "1.0.0",
    description: "加入购物车",
    inputSchema: {
      type: "object",
      properties: {
        productName: { type: "string" },
        quantity: { type: "number" },
      },
      required: ["productName", "quantity"],
    },
    sideEffect: "ui" as const,
    replayPolicy: "never" as const,
    riskLevel: "medium" as const,
  },
  {
    name: "removeFromCart",
    version: "1.0.0",
    description: "从购物车移除",
    inputSchema: {
      type: "object",
      properties: { productName: { type: "string" } },
      required: ["productName"],
    },
    sideEffect: "ui" as const,
    replayPolicy: "never" as const,
    riskLevel: "medium" as const,
  },
  {
    name: "getReservationList",
    version: "1.0.0",
    description: "查看当前预约记录",
    inputSchema: { type: "object" },
    sideEffect: "none" as const,
    replayPolicy: "safe" as const,
    riskLevel: "low" as const,
  },
  {
    name: "reserveBookByTitle",
    version: "1.0.0",
    description: "创建图书预约",
    inputSchema: {
      type: "object",
      properties: { title: { type: "string" } },
      required: ["title"],
    },
    sideEffect: "external" as const,
    replayPolicy: "never" as const,
    riskLevel: "high" as const,
    requiresConfirmation: true,
  },
  {
    name: "listInventory",
    version: "1.0.0",
    description: "查询库存，可按最大库存量筛选",
    inputSchema: {
      type: "object",
      properties: { maxQty: { type: "number" } },
    },
    sideEffect: "none" as const,
    replayPolicy: "safe" as const,
    riskLevel: "low" as const,
  },
];

describe("skill tool route enrichment", () => {
  it.each(["帮我看下闸口", "帮我看一下闸口", "给我看看便道一"])(
    "recognizes conversational open requests: %s",
    (question) => {
      expect(hasOpenTargetIntent(question)).toBe(true);
      expect(extractOpenTargetName(question)).toMatch(/(?:闸口|便道一)/u);
    },
  );

  it("locks an exact named catalog target before semantic Skill routing", () => {
    const skill = {
      name: "skill.monitoring",
      description: "视频监控",
      allowedTools: ["playVideoFullscreen"],
      responseStrategy: "tool_answer" as const,
    };
    const tool = {
      name: "playVideoFullscreen",
      version: "1.0.0",
      description: "按通道 ID 播放监控",
      inputSchema: {
        type: "object",
        properties: { videoChannelId: { type: "string" } },
      },
      sideEffect: "ui" as const,
      replayPolicy: "never" as const,
      riskLevel: "low" as const,
    };

    expect(
      routeViaNamedTargetCatalog(
        "查看二郎山隧洞项目隧洞洞口",
        [tool],
        [skill],
        [
          {
            skillName: "skill.monitoring",
            toolName: "playVideoFullscreen",
            inputKey: "videoChannelId",
            targets: [
              {
                id: "tunnel_entrance",
                name: "隧洞进口监控",
                aliases: ["二郎山隧洞项目隧洞洞口"],
              },
            ],
          },
        ],
      ),
    ).toEqual({
      route: "action",
      matchedSkillNames: ["skill.monitoring"],
      requestedToolNames: ["playVideoFullscreen"],
      toolInput: { videoChannelId: "tunnel_entrance" },
      confidence: 1,
      reason:
        "Deterministic named target matched tunnel_entrance → playVideoFullscreen.",
    });
  });

  it("extracts named targets without product-specific cleanup", () => {
    expect(extractOpenTargetName("打开 Classic Tee")).toBe("Classic Tee");
    expect(extractMonitorTargetName("查看 Main Camera")).toBe("Main Camera");
  });

  it("routes a named product request to the skill's open tool", () => {
    const route: SkillRouteResult = {
      route: "action",
      matchedSkillNames: ["skill.products"],
      requestedToolNames: ["getProductList"],
      confidence: 0.9,
      reason: "model picked list tool",
    };
    const enriched = enrichSkillToolRoute(
      "打开 Classic Tee",
      route,
      [productSkill],
      clientTools,
    );
    expect(enriched.requestedToolNames).toEqual(["openProduct"]);
    expect(enriched.toolInput).toEqual({ productName: "Classic Tee" });
  });

  it("routes a named media request using its own required argument name", () => {
    const route: SkillRouteResult = {
      route: "action",
      matchedSkillNames: ["skill.media"],
      requestedToolNames: ["getChannelList"],
      confidence: 0.9,
      reason: "model picked list tool",
    };
    const enriched = enrichSkillToolRoute(
      "播放 Main Camera",
      route,
      [mediaSkill],
      clientTools,
    );
    expect(enriched.requestedToolNames).toEqual(["playChannel"]);
    expect(enriched.toolInput).toEqual({ name: "Main Camera" });
  });

  it("corrects a catalog opener to the targetable player for a named item", () => {
    const skill = {
      name: "skill.monitoring",
      description: "视频监控",
      allowedTools: ["openVideoMonitoring", "playVideoFullscreen"],
      responseStrategy: "tool_answer" as const,
    };
    const tools = [
      {
        name: "openVideoMonitoring",
        version: "1.0.0",
        description: "仅打开视频监控列表，不播放具体通道",
        inputSchema: { type: "object", properties: {} },
        sideEffect: "ui" as const,
        replayPolicy: "never" as const,
        riskLevel: "low" as const,
      },
      {
        name: "playVideoFullscreen",
        version: "1.0.0",
        description: "按通道 ID 或名称播放监控",
        inputSchema: {
          type: "object",
          properties: {
            videoChannelId: { type: "string" },
            name: { type: "string" },
          },
        },
        sideEffect: "ui" as const,
        replayPolicy: "never" as const,
        riskLevel: "low" as const,
      },
    ];
    const enriched = enrichSkillToolRoute(
      "查看二郎山隧洞项目隧洞洞口",
      {
        route: "action",
        matchedSkillNames: [skill.name],
        requestedToolNames: ["openVideoMonitoring"],
        confidence: 0.9,
        reason: "model selected the catalog opener",
      },
      [skill],
      tools,
    );

    expect(enriched.requestedToolNames).toEqual(["playVideoFullscreen"]);
    expect(enriched.toolInput).toEqual({
      name: "二郎山隧洞项目隧洞洞口",
    });
  });

  it("keeps list queries on a unique read-only tool", () => {
    const route: SkillRouteResult = {
      route: "action",
      matchedSkillNames: ["skill.products"],
      requestedToolNames: [],
      confidence: 0.9,
      reason: "list",
    };
    const enriched = enrichSkillToolRoute(
      "目前有哪些商品",
      route,
      [productSkill],
      clientTools,
    );
    expect(enriched.requestedToolNames).toEqual(["getProductList"]);
    expect(isSkillListQuery("目前有哪些商品")).toBe(true);
  });

  it("preserves optional list filters extracted from the user request", () => {
    const route: SkillRouteResult = {
      route: "action",
      matchedSkillNames: ["skill.inventory"],
      requestedToolNames: ["listInventory"],
      toolInput: { maxQty: 10 },
      confidence: 0.93,
      reason: "filtered inventory list",
    };
    const enriched = enrichSkillToolRoute(
      "查看库存低于10的物料有哪些",
      route,
      [inventorySkill],
      clientTools,
    );
    expect(enriched.requestedToolNames).toEqual(["listInventory"]);
    expect(enriched.toolInput).toEqual({ maxQty: 10 });
  });

  it("does not rewrite non-open mutations from another action family", () => {
    const route: SkillRouteResult = {
      route: "action",
      matchedSkillNames: ["skill.cart"],
      requestedToolNames: ["addToCart"],
      toolInput: { productName: "Classic Tee", quantity: 2 },
      confidence: 0.94,
      reason: "cart mutation",
    };
    const enriched = enrichSkillToolRoute(
      "把 Classic Tee 加 2 件到购物车",
      route,
      [cartSkill],
      clientTools,
    );
    expect(enriched.requestedToolNames).toEqual(["addToCart"]);
    expect(enriched.toolInput).toEqual({
      productName: "Classic Tee",
      quantity: 2,
    });
  });

  it("never infers a write tool as open from a single string argument", () => {
    const route: SkillRouteResult = {
      route: "action",
      matchedSkillNames: ["skill.reservations"],
      requestedToolNames: ["getReservationList"],
      confidence: 0.91,
      reason: "model chose safe read",
    };
    const enriched = enrichSkillToolRoute(
      "查看《活着》",
      route,
      [reservationSkill],
      clientTools,
    );
    expect(enriched.requestedToolNames).toEqual(["getReservationList"]);
    expect(enriched.requestedToolNames).not.toContain("reserveBookByTitle");
  });

  it("does not guess a tool when multiple skills are matched", () => {
    const route: SkillRouteResult = {
      route: "action",
      matchedSkillNames: ["skill.products", "skill.media"],
      requestedToolNames: [],
      confidence: 0.72,
      reason: "ambiguous domain",
    };
    const enriched = enrichSkillToolRoute(
      "打开 Main Camera",
      route,
      [productSkill, mediaSkill],
      clientTools,
    );
    expect(enriched.requestedToolNames).toEqual([]);
  });

  it("recognizes English list and open intent families", () => {
    expect(isSkillListQuery("list available products")).toBe(true);
    expect(hasOpenTargetIntent("open Classic Tee")).toBe(true);
  });

  it("keeps query-relevant examples even when they are late in a large Skill catalog", () => {
    const catalog = buildSkillCatalog(
      [
        {
          ...mediaSkill,
          capabilityExamples: [
            "打开大坝监控",
            "播放隧洞监控",
            "看看进水口",
            "显示厂房视频",
            "查看生活区",
            "打开料场",
            "我想看一下钢筋棚加工区2",
            "关闭当前监控",
          ],
        },
      ],
      clientTools,
      "我想看一下钢筋棚加工区2",
    );

    expect(catalog[0]?.capabilityExamples).toContain("我想看一下钢筋棚加工区2");
    expect(catalog[0]?.capabilityExamples).toHaveLength(6);
  });

  it("never overwrites sibling set*/start* UI tools with a focus*/enter*/open* tool", () => {
    const layerSkill = {
      name: "skill.layer.control",
      description: "图层与图例控制",
      allowedTools: [
        "setGeojsonVisibility",
        "setEcologyLayersAllVisibility",
        "focusConstructionDept",
        "closeEcologyInfoPopup",
        "setLegendVisibility",
      ],
      responseStrategy: "tool_answer" as const,
    };
    const layerTools = [
      {
        name: "setGeojsonVisibility",
        version: "1.0.0",
        description: "设置主场景地图图层显隐",
        inputSchema: {
          type: "object" as const,
          properties: {
            key: { type: "string" },
            visible: { type: "boolean" },
          },
          required: ["key", "visible"],
        },
        sideEffect: "ui" as const,
        replayPolicy: "never" as const,
        riskLevel: "low" as const,
      },
      {
        name: "setEcologyLayersAllVisibility",
        version: "1.0.0",
        description: "一键显示（true）或隐藏（false）全部 10 个生态敏感区图层。",
        inputSchema: {
          type: "object" as const,
          properties: { visible: { type: "boolean" } },
          required: ["visible"],
        },
        sideEffect: "ui" as const,
        replayPolicy: "never" as const,
        riskLevel: "low" as const,
      },
      {
        name: "focusConstructionDept",
        version: "1.0.0",
        description: "显示施工项目部图层并飞向定位指定施工项目部。",
        inputSchema: {
          type: "object" as const,
          properties: { name: { type: "string" } },
          required: ["name"],
        },
        sideEffect: "ui" as const,
        replayPolicy: "never" as const,
        riskLevel: "low" as const,
      },
      {
        name: "closeEcologyInfoPopup",
        version: "1.0.0",
        description: "关闭生态弹窗",
        inputSchema: { type: "object" as const, properties: {} },
        sideEffect: "ui" as const,
        replayPolicy: "never" as const,
        riskLevel: "low" as const,
      },
      {
        name: "setLegendVisibility",
        version: "1.0.0",
        description: "展开或收起左下角地图图例",
        inputSchema: {
          type: "object" as const,
          properties: { visible: { type: "boolean" } },
          required: ["visible"],
        },
        sideEffect: "ui" as const,
        replayPolicy: "never" as const,
        riskLevel: "low" as const,
      },
    ];

    const ecologyRoute = enrichSkillToolRoute(
      "显示全部生态敏感区",
      {
        route: "action",
        matchedSkillNames: ["skill.layer.control"],
        requestedToolNames: ["setEcologyLayersAllVisibility"],
        toolInput: { visible: true },
        confidence: 0.96,
        reason: "model selected setEcologyLayersAllVisibility",
      },
      [layerSkill],
      layerTools,
    );
    expect(ecologyRoute.requestedToolNames).toEqual([
      "setEcologyLayersAllVisibility",
    ]);
    expect(ecologyRoute.toolInput).toEqual({ visible: true });

    const geojsonRoute = enrichSkillToolRoute(
      "显示南干线图层",
      {
        route: "action",
        matchedSkillNames: ["skill.layer.control"],
        requestedToolNames: ["setGeojsonVisibility"],
        toolInput: { key: "南干线", visible: true },
        confidence: 0.96,
        reason: "model selected setGeojsonVisibility",
      },
      [layerSkill],
      layerTools,
    );
    expect(geojsonRoute.requestedToolNames).toEqual(["setGeojsonVisibility"]);
    expect(geojsonRoute.toolInput).toEqual({ key: "南干线", visible: true });

    const deferredRoute = enrichSkillToolRoute(
      "打开大熊猫国家公园图层",
      {
        route: "action",
        matchedSkillNames: ["skill.layer.control"],
        requestedToolNames: [],
        confidence: 0.9,
        reason: "defer tool choice to selectSkillTool",
      },
      [layerSkill],
      layerTools,
    );
    expect(deferredRoute.requestedToolNames).toEqual([]);

    const focusRoute = enrichSkillToolRoute(
      "定位到中铁十八局项目部",
      {
        route: "action",
        matchedSkillNames: ["skill.layer.control"],
        requestedToolNames: ["focusConstructionDept"],
        toolInput: {},
        confidence: 0.95,
        reason: "model selected focusConstructionDept",
      },
      [layerSkill],
      layerTools,
    );
    expect(focusRoute.requestedToolNames).toEqual(["focusConstructionDept"]);
    expect(focusRoute.toolInput).toEqual({ name: "中铁十八局项目部" });
  });

  it("never overwrites startTunnelSegmentRoam or setLudingEnvironmentPanel with sibling open/enter tools", () => {
    const roamSkill = {
      name: "skill.tunnel.roam",
      description: "二郎山隧洞全线漫游",
      allowedTools: ["enterMainTunnelRoam", "startTunnelSegmentRoam"],
      responseStrategy: "tool_answer" as const,
    };
    const roamTools = [
      {
        name: "enterMainTunnelRoam",
        version: "1.0.0",
        description: "打开隧洞全线三维漫游",
        inputSchema: {
          type: "object" as const,
          properties: { fromLudingsIntake: { type: "boolean" } },
        },
        sideEffect: "ui" as const,
        replayPolicy: "never" as const,
        riskLevel: "low" as const,
      },
      {
        name: "startTunnelSegmentRoam",
        version: "1.0.0",
        description: "播放分段漫游",
        inputSchema: {
          type: "object" as const,
          properties: { segment: { type: "integer", enum: [1, 2, 3] } },
          required: ["segment"],
        },
        sideEffect: "ui" as const,
        replayPolicy: "never" as const,
        riskLevel: "low" as const,
      },
    ];
    const enrichedRoam = enrichSkillToolRoute(
      "播放隧洞第一段漫游",
      {
        route: "action",
        matchedSkillNames: ["skill.tunnel.roam"],
        requestedToolNames: ["startTunnelSegmentRoam"],
        toolInput: { segment: 1 },
        confidence: 0.95,
        reason: "segment roam",
      },
      [roamSkill],
      roamTools,
    );
    expect(enrichedRoam.requestedToolNames).toEqual(["startTunnelSegmentRoam"]);
    expect(enrichedRoam.toolInput).toEqual({ segment: 1 });

    const ludingSkill = {
      name: "skill.luding.preview",
      description: "泸定取水口三维实景",
      allowedTools: ["openLudingPreview", "setLudingEnvironmentPanel"],
      responseStrategy: "tool_answer" as const,
    };
    const ludingTools = [
      {
        name: "openLudingPreview",
        version: "1.0.0",
        description: "打开泸定取水口三维实景",
        inputSchema: { type: "object" as const, properties: {} },
        sideEffect: "ui" as const,
        replayPolicy: "never" as const,
        riskLevel: "low" as const,
      },
      {
        name: "setLudingEnvironmentPanel",
        version: "1.0.0",
        description: "打开或关闭环境设置侧边栏",
        inputSchema: {
          type: "object" as const,
          properties: { open: { type: "boolean" } },
          required: ["open"],
        },
        sideEffect: "ui" as const,
        replayPolicy: "never" as const,
        riskLevel: "low" as const,
      },
    ];
    const enrichedLuding = enrichSkillToolRoute(
      "打开泸定环境设置",
      {
        route: "action",
        matchedSkillNames: ["skill.luding.preview"],
        requestedToolNames: ["setLudingEnvironmentPanel"],
        toolInput: { open: true },
        confidence: 0.95,
        reason: "luding env panel",
      },
      [ludingSkill],
      ludingTools,
    );
    expect(enrichedLuding.requestedToolNames).toEqual([
      "setLudingEnvironmentPanel",
    ]);
    expect(enrichedLuding.toolInput).toEqual({ open: true });
  });

  it("never injects free-form text into enum-constrained string properties", () => {
    const overviewSkill = {
      name: "skill.project.overview",
      description: "工程总览",
      allowedTools: ["openParticipantCompanyDetail"],
      responseStrategy: "tool_answer" as const,
    };
    const overviewTools = [
      {
        name: "openParticipantCompanyDetail",
        version: "1.0.0",
        description: "打开参建单位详情弹窗",
        inputSchema: {
          type: "object" as const,
          properties: {
            category: {
              type: "string",
              enum: ["total", "设计单位", "监理单位", "施工单位", "其他单位"],
            },
          },
          additionalProperties: false,
        },
        sideEffect: "ui" as const,
        replayPolicy: "never" as const,
        riskLevel: "low" as const,
      },
    ];

    const enriched = enrichSkillToolRoute(
      "查看参建单位详情",
      {
        route: "action",
        matchedSkillNames: ["skill.project.overview"],
        requestedToolNames: ["openParticipantCompanyDetail"],
        toolInput: {},
        confidence: 1,
        reason:
          "Exact consumer tool example matched openParticipantCompanyDetail.",
      },
      [overviewSkill],
      overviewTools,
    );

    expect(enriched.requestedToolNames).toEqual([
      "openParticipantCompanyDetail",
    ]);
    expect(enriched.toolInput).toEqual({});
  });

  it("preserves targeted read tools and deterministic exact tool examples", () => {
    const bimSkill = {
      name: "skill.bim",
      description: "水工建筑物",
      allowedTools: ["getHydraulicStructureInfo", "openBimBuilding"],
      responseStrategy: "tool_answer" as const,
    };
    const bimTools = [
      {
        name: "getHydraulicStructureInfo",
        version: "1.0.0",
        description: "查询水工建筑物关键参数",
        inputSchema: {
          type: "object" as const,
          properties: { target: { type: "string" } },
          required: ["target"],
        },
        sideEffect: "none" as const,
        replayPolicy: "safe" as const,
        riskLevel: "low" as const,
      },
      {
        name: "openBimBuilding",
        version: "1.0.0",
        description: "打开指定水工建筑物三维视图",
        inputSchema: {
          type: "object" as const,
          properties: { target: { type: "string" } },
          required: ["target"],
        },
        sideEffect: "ui" as const,
        replayPolicy: "never" as const,
        riskLevel: "low" as const,
      },
    ];

    const targetedRead = enrichSkillToolRoute(
      "查看青龙岗分水枢纽关键参数",
      {
        route: "action",
        matchedSkillNames: ["skill.bim"],
        requestedToolNames: ["getHydraulicStructureInfo"],
        toolInput: { target: "青龙岗分水枢纽" },
        confidence: 0.94,
        reason: "targeted parameter read",
      },
      [bimSkill],
      bimTools,
    );
    expect(targetedRead.requestedToolNames).toEqual([
      "getHydraulicStructureInfo",
    ]);
    expect(targetedRead.toolInput).toEqual({ target: "青龙岗分水枢纽" });

    const monitoringSkill = {
      name: "skill.monitoring",
      description: "视频监控",
      allowedTools: ["openVideoMonitoring", "playVideoFullscreen"],
      responseStrategy: "tool_answer" as const,
    };
    const monitoringTools = [
      {
        name: "openVideoMonitoring",
        version: "1.0.0",
        description: "仅打开视频监控列表，不播放具体通道",
        inputSchema: { type: "object" as const, properties: {} },
        sideEffect: "ui" as const,
        replayPolicy: "never" as const,
        riskLevel: "low" as const,
      },
      {
        name: "playVideoFullscreen",
        version: "1.0.0",
        description: "按通道 ID 或名称播放监控",
        inputSchema: {
          type: "object" as const,
          properties: {
            videoChannelId: { type: "string" },
            name: { type: "string" },
          },
        },
        sideEffect: "ui" as const,
        replayPolicy: "never" as const,
        riskLevel: "low" as const,
      },
    ];

    const exactCatalogOpener = enrichSkillToolRoute(
      "打开视频监控",
      {
        route: "action",
        matchedSkillNames: ["skill.monitoring"],
        requestedToolNames: ["openVideoMonitoring"],
        toolInput: {},
        confidence: 1,
        reason: "Exact consumer tool example matched openVideoMonitoring.",
      },
      [monitoringSkill],
      monitoringTools,
    );
    expect(exactCatalogOpener.requestedToolNames).toEqual([
      "openVideoMonitoring",
    ]);

    const namedTarget = enrichSkillToolRoute(
      "查看二郎山隧洞项目隧洞洞口",
      {
        route: "action",
        matchedSkillNames: ["skill.monitoring"],
        requestedToolNames: ["playVideoFullscreen"],
        toolInput: { videoChannelId: "tunnel_entrance" },
        confidence: 1,
        reason:
          "Deterministic named target matched tunnel_entrance → playVideoFullscreen.",
      },
      [monitoringSkill],
      monitoringTools,
    );
    expect(namedTarget.toolInput).toEqual({
      videoChannelId: "tunnel_entrance",
    });
  });
});
