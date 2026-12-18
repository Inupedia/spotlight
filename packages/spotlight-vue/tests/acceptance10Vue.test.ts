// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createApp, defineComponent, h, nextTick, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { clearAutoDiscoveredToolsForTests } from "@inupedia/spotlight-client";
import {
  SPOTLIGHT_SCOPE_KEY,
  avatarPlugin,
  createSpotlight,
  elementPlusAdapter,
  getSpotlightClientTools,
  getSpotlightConfig,
  isGatedElementPlusButton,
  renderSpotlightMarkdownHtml,
  resolveSpotlightUiMode,
  useSpotlight,
  useSpotlightContext,
  useSpotlightReady,
  useSpotlightStore,
  voicePlugin,
  type SpotlightRouterLike,
  type SpotlightScope,
} from "../src/index.js";
import { resetDynamicScopeForTests } from "../src/runtime/dynamicScope.js";
import { resetSpotlightRuntimeForTests } from "../src/testing/index.js";

afterEach(() => {
  document.body.innerHTML = "";
  resetSpotlightRuntimeForTests();
  resetDynamicScopeForTests();
  clearAutoDiscoveredToolsForTests();
});

describe("Spotlight 1.0 Vue Acceptance Suite (#3-UI, #7, #8, #9, #11-ElementPlus)", () => {
  it("Acceptance #3 (Vue UI): manages interactive pendingToolApproval prompt lifecycle and fail-closed decision", async () => {
    setActivePinia(createPinia());
    const store = useSpotlightStore();
    expect(store.pendingToolApproval).toBeNull();

    const approvalPromise = store.requestToolApproval({
      correlationId: "corr-ui-1",
      toolName: "archiveProject",
      description: "归档测试项目",
      input: { projectId: "p-1" },
      riskLevel: "high",
    });

    expect(store.pendingToolApproval).toMatchObject({
      correlationId: "corr-ui-1",
      toolName: "archiveProject",
    });

    store.decidePendingToolApproval(false);
    await expect(approvalPromise).resolves.toBe(false);
    expect(store.pendingToolApproval).toBeNull();

    const approvalPromise2 = store.requestToolApproval({
      correlationId: "corr-ui-2",
      toolName: "archiveProject",
      input: { projectId: "p-2" },
    });
    store.decidePendingToolApproval(true);
    await expect(approvalPromise2).resolves.toBe(true);
    expect(store.pendingToolApproval).toBeNull();
  });

  it("Acceptance #7: isolates tools, uiContext slices, and ready barriers across two concurrent Vue instances (0 cross-window execution)", async () => {
    const hostA = document.createElement("div");
    const hostB = document.createElement("div");
    document.body.append(hostA, hostB);

    let appACalled = 0;
    let appBCalled = 0;

    const AppA = defineComponent({
      setup() {
        useSpotlightContext("tenant", () => ({ app: "alpha" }));
        useSpotlight({
          pingAlpha: {
            description: "Ping Alpha only",
            handler: () => {
              appACalled += 1;
              return "alpha-ok";
            },
          },
        });
        return () => h("div", "App A");
      },
    });

    const AppB = defineComponent({
      setup() {
        useSpotlightContext("tenant", () => ({ app: "beta" }));
        useSpotlight({
          pingBeta: {
            description: "Ping Beta only",
            handler: () => {
              appBCalled += 1;
              return "beta-ok";
            },
          },
        });
        return () => h("div", "App B");
      },
    });

    const appA = createApp(AppA);
    appA.use(createPinia());
    appA.use(
      createSpotlight({
        projectId: "proj-a",
        server: "http://localhost:8787",
        enabled: false,
        isolateAutoDiscovered: true,
      }),
    );
    appA.mount(hostA);

    const appB = createApp(AppB);
    appB.use(createPinia());
    appB.use(
      createSpotlight({
        projectId: "proj-b",
        server: "http://localhost:8787",
        enabled: false,
        isolateAutoDiscovered: true,
      }),
    );
    appB.mount(hostB);

    const scopeA = (appA._context.provides as Record<symbol, unknown>)[
      SPOTLIGHT_SCOPE_KEY as unknown as symbol
    ] as SpotlightScope;
    const scopeB = (appB._context.provides as Record<symbol, unknown>)[
      SPOTLIGHT_SCOPE_KEY as unknown as symbol
    ] as SpotlightScope;
    const regA = getSpotlightClientTools(scopeA);
    const regB = getSpotlightClientTools(scopeB);

    expect(regA.has("pingAlpha")).toBe(true);
    expect(regA.has("pingBeta")).toBe(false);
    expect(regB.has("pingBeta")).toBe(true);
    expect(regB.has("pingAlpha")).toBe(false);

    expect(scopeA.composeEffectiveUiContext()).toEqual({
      tenant: { app: "alpha" },
    });
    expect(scopeB.composeEffectiveUiContext()).toEqual({
      tenant: { app: "beta" },
    });

    await regA.execute("pingAlpha", {});
    expect(appACalled).toBe(1);
    expect(appBCalled).toBe(0);

    appA.unmount();
    appB.unmount();
  });

  it("Acceptance #8: dynamically updates navigateToRoute after post-login router.addRoute()", async () => {
    const routes = [
      { path: "/login", name: "Login", meta: { title: "登录" } },
    ];
    const currentRoute = ref(routes[0]!);
    const afterEachHooks: Array<() => void> = [];

    const mockRouter: SpotlightRouterLike = {
      currentRoute,
      getRoutes: () => [...routes],
      addRoute(parentOrRoute: unknown, maybeRoute?: unknown) {
        const record = (maybeRoute ?? parentOrRoute) as {
          path: string;
          name?: string;
          meta?: Record<string, unknown>;
        };
        routes.push({
          path: record.path,
          name: record.name ?? "Dynamic",
          meta: { title: String(record.meta?.title ?? record.path) },
        });
        return () => {};
      },
      afterEach(guard) {
        afterEachHooks.push(() => guard());
        return () => {};
      },
      async push(to) {
        const targetPath = typeof to === "string" ? to : String(to.path ?? "");
        const matched = routes.find((r) => r.path === targetPath);
        if (matched) currentRoute.value = matched;
        for (const fn of afterEachHooks) fn();
      },
    };

    const host = document.createElement("div");
    document.body.appendChild(host);
    const app = createApp({ render: () => h("div") });
    app.use(createPinia());
    app.use(
      createSpotlight({
        router: mockRouter,
        projectId: "rbac-app",
        server: "http://localhost:8787",
        enabled: false,
      }),
    );
    app.mount(host);

    const reg = getSpotlightClientTools();
    // With only 1 public route (/login), navigateToRoute is omitted until navigable routes exist
    expect(
      reg.listActiveDescriptors().find((t) => t.name === "navigateToRoute"),
    ).toBeUndefined();

    // Simulate post-login RBAC dynamic route injection
    mockRouter.addRoute!({
      path: "/admin/audit",
      name: "AdminAudit",
      meta: { title: "审计中心" },
    });
    await nextTick();

    const updatedNav = getSpotlightClientTools()
      .listActiveDescriptors()
      .find((t) => t.name === "navigateToRoute");
    expect(
      (updatedNav?.inputSchema as { properties?: { path?: { enum?: string[] } } })
        ?.properties?.path?.enum,
    ).toEqual(["/login", "/admin/audit"]);

    const navResult = await reg.execute("navigateToRoute", {
      path: "/admin/audit",
    });
    expect(navResult).toMatchObject({
      ok: true,
      path: "/admin/audit",
      title: "审计中心",
    });

    app.unmount();
  });

  it("Acceptance #9: awaits useSpotlightReady async/GIS barrier before snapshotting state and degrades gracefully on timeout", async () => {
    const gisLoaded = ref(false);
    const loadedLayers = ref<string[]>([]);

    const GisScene = defineComponent({
      setup() {
        useSpotlightReady(() => gisLoaded.value, {
          label: "cesium-ecology-layers",
          timeoutMs: 1_000,
        });
        useSpotlightContext("gis", () => ({
          ready: gisLoaded.value,
          layers: [...loadedLayers.value],
        }));
        return () => h("div", "Cesium Scene");
      },
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const app = createApp(GisScene);
    app.use(createPinia());
    app.use(
      createSpotlight({
        projectId: "gis-app",
        server: "http://localhost:8787",
        enabled: false,
      }),
    );
    app.mount(host);

    const scope = (app._context.provides as Record<symbol, unknown>)[
      SPOTLIGHT_SCOPE_KEY as unknown as symbol
    ] as SpotlightScope;

    setTimeout(() => {
      loadedLayers.value = ["生态保护红线", "自然保护区"];
      gisLoaded.value = true;
    }, 60);

    const readyRes = await scope.waitForReady({ timeoutMs: 1_000 });
    expect(readyRes.ready).toBe(true);
    expect(readyRes.timedOut).toEqual([]);
    expect(scope.composeEffectiveUiContext()).toEqual({
      gis: {
        ready: true,
        layers: ["生态保护红线", "自然保护区"],
      },
    });

    // Verify graceful timeout degradation + _readiness injection + requiresReady tool gating
    gisLoaded.value = false;
    const timeoutRes = await scope.waitForReady({ timeoutMs: 50 });
    expect(timeoutRes.ready).toBe(false);
    expect(timeoutRes.status).toBe("not_ready");
    expect(timeoutRes.timedOut).toContain("cesium-ecology-layers");
    expect(scope.composeEffectiveUiContext()).toMatchObject({
      _readiness: {
        status: "not_ready",
        ready: false,
        timedOut: ["cesium-ecology-layers"],
      },
    });

    app.unmount();
  });

  it("P0-5: gates tools declaring requiresReady while allowing independent tools to continue operating", async () => {
    const mapReady = ref(false);

    const MixedScene = defineComponent({
      setup() {
        useSpotlightReady(() => mapReady.value, {
          label: "gis-engine",
          timeoutMs: 80,
        });
        useSpotlight(
          {
            flyToDam: {
              description: "飞向大坝三维视角",
              handler: () => ({ flew: true }),
            },
          },
          { requiresReady: "gis-engine" },
        );
        useSpotlight({
          openHelpDrawer: {
            description: "打开帮助说明抽屉",
            handler: () => ({ helpOpened: true }),
          },
        });
        return () => h("div", "Mixed Scene");
      },
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const app = createApp(MixedScene);
    app.use(createPinia());
    app.use(
      createSpotlight({
        projectId: "mixed-gis",
        server: "http://localhost:8787",
        enabled: false,
        isolateAutoDiscovered: true,
      }),
    );
    app.mount(host);

    const scope = (app._context.provides as Record<symbol, unknown>)[
      SPOTLIGHT_SCOPE_KEY as unknown as symbol
    ] as SpotlightScope;
    const reg = getSpotlightClientTools(scope);

    // While gis-engine is not ready, flyToDam is withheld from activeTools, but openHelpDrawer stays active!
    const unreadyActive = scope
      .collectActiveToolDescriptors([])
      .map((t) => t.name);
    expect(unreadyActive).not.toContain("flyToDam");
    expect(unreadyActive).toContain("openHelpDrawer");
    await expect(reg.execute("flyToDam", {})).resolves.toMatchObject({
      ok: false,
      status: "not_ready",
      timedOut: ["gis-engine"],
    });
    await expect(reg.execute("openHelpDrawer", {})).resolves.toEqual({
      helpOpened: true,
    });

    // Once gis-engine becomes ready, flyToDam automatically unlocks!
    mapReady.value = true;
    await scope.waitForReady({ timeoutMs: 200 });
    const readyActive = scope
      .collectActiveToolDescriptors([])
      .map((t) => t.name);
    expect(readyActive).toContain("flyToDam");
    await expect(reg.execute("flyToDam", {})).resolves.toEqual({ flew: true });

    app.unmount();
  });

  it("P0-6 & P1-1: scopes Element Plus DOM to each Vue app container by default and disambiguates duplicate same-name tabs", async () => {
    const hostA = document.createElement("div");
    hostA.id = "vue-app-a";
    const hostB = document.createElement("div");
    hostB.id = "vue-app-b";
    document.body.append(hostA, hostB);

    let appATab0Clicked = 0;
    let appATab1Clicked = 0;
    let appBTabClicked = 0;

    const AppA = defineComponent({
      setup() {
        return () =>
          h("div", [
            h("section", { id: "overview-card" }, [
              h("div", { class: "el-tabs" }, [
                h(
                  "div",
                  {
                    class: "el-tabs__item",
                    onClick: () => {
                      appATab0Clicked += 1;
                    },
                  },
                  "详情",
                ),
              ]),
            ]),
            h("section", { id: "progress-card" }, [
              h("div", { class: "el-tabs" }, [
                h(
                  "div",
                  {
                    class: "el-tabs__item",
                    onClick: () => {
                      appATab1Clicked += 1;
                    },
                  },
                  "详情",
                ),
              ]),
            ]),
          ]);
      },
    });

    const AppB = defineComponent({
      setup() {
        return () =>
          h("div", { class: "el-tabs" }, [
            h(
              "div",
              {
                class: "el-tabs__item",
                onClick: () => {
                  appBTabClicked += 1;
                },
              },
              "外部应用独占标签",
            ),
          ]);
      },
    });

    const appA = createApp(AppA);
    appA.use(createPinia());
    appA.use(
      createSpotlight({
        projectId: "app-a",
        server: "http://localhost:8787",
        enabled: false,
        isolateAutoDiscovered: true,
        // Notice: NO rootSelector passed! Must auto-scope to #vue-app-a!
        adapters: [elementPlusAdapter()],
      }),
    );
    appA.mount(hostA);

    const appB = createApp(AppB);
    appB.use(createPinia());
    appB.use(
      createSpotlight({
        projectId: "app-b",
        server: "http://localhost:8787",
        enabled: false,
        isolateAutoDiscovered: true,
        adapters: [elementPlusAdapter()],
      }),
    );
    appB.mount(hostB);

    const scopeA = (appA._context.provides as Record<symbol, unknown>)[
      SPOTLIGHT_SCOPE_KEY as unknown as symbol
    ] as SpotlightScope;
    const regA = getSpotlightClientTools(scopeA);

    // 1. App A CANNOT see or click App B's tab!
    const crossRes = await regA.execute("ep_switch_tab", {
      label: "外部应用独占标签",
    });
    expect(crossRes).toMatchObject({ ok: false });
    expect(appBTabClicked).toBe(0);

    // 2. Duplicate "详情" tabs in App A trigger disambiguation instead of blind first-match click!
    const ambigRes = (await regA.execute("ep_switch_tab", {
      label: "详情",
    })) as {
      ok: boolean;
      ambiguous?: boolean;
      candidates?: Array<{ index: number; context: string }>;
    };
    expect(ambigRes.ok).toBe(false);
    expect(ambigRes.ambiguous).toBe(true);
    expect(ambigRes.candidates).toEqual([
      { index: 0, label: "详情", context: "#overview-card" },
      { index: 1, label: "详情", context: "#progress-card" },
    ]);
    expect(appATab0Clicked).toBe(0);
    expect(appATab1Clicked).toBe(0);

    // 3. Passing index=1 selects the exact #progress-card tab!
    const exactRes = await regA.execute("ep_switch_tab", {
      label: "详情",
      index: 1,
    });
    expect(exactRes).toMatchObject({ ok: true, switchedTo: "详情" });
    expect(appATab0Clicked).toBe(0);
    expect(appATab1Clicked).toBe(1);

    appA.unmount();
    appB.unmount();
  });

  it("Acceptance #11 (Element Plus L1 adapter): inspects tables/tabs, switches tabs, fills filters, and blocks danger/submit buttons by default", async () => {
    const container = document.createElement("div");
    container.id = "ep-host";
    container.innerHTML = `
      <div class="el-tabs">
        <div class="el-tabs__item is-active" id="tab-1">工程进度</div>
        <div class="el-tabs__item" id="tab-2">投资概览</div>
      </div>
      <div class="el-form-item">
        <label class="el-form-item__label">标段名称：</label>
        <input type="text" id="filter-input" value="" />
      </div>
      <div class="el-table">
        <div class="el-table__header-wrapper"><table><thead><tr><th>标段</th><th>状态</th></tr></thead></table></div>
        <div class="el-table__body-wrapper"><table><tbody><tr class="el-table__row"><td>二郎山隧洞</td><td>正常施工</td></tr></tbody></table></div>
      </div>
      <button class="el-button" id="btn-refresh">刷新视图</button>
      <button class="el-button el-button--danger" id="btn-delete">删除标段</button>
      <button class="el-button" type="submit" id="btn-submit">提交审批</button>
    `;
    document.body.appendChild(container);

    const tab2 = container.querySelector("#tab-2") as HTMLElement;
    let tab2Clicked = false;
    tab2.addEventListener("click", () => {
      tab2Clicked = true;
      container.querySelector("#tab-1")?.classList.remove("is-active");
      tab2.classList.add("is-active");
    });

    let deleteClicked = false;
    const deleteBtn = container.querySelector("#btn-delete")!;
    deleteBtn.addEventListener("click", () => {
      deleteClicked = true;
    });
    expect(isGatedElementPlusButton(deleteBtn)).toBe(true);
    expect(
      isGatedElementPlusButton(container.querySelector("#btn-submit")!),
    ).toBe(true);

    const mountTarget = document.createElement("div");
    document.body.appendChild(mountTarget);
    const app = createApp({ render: () => h("div") });
    app.use(createPinia());
    app.use(
      createSpotlight({
        projectId: "ep-demo",
        server: "http://localhost:8787",
        enabled: false,
        isolateAutoDiscovered: true,
        adapters: [elementPlusAdapter({ rootSelector: "#ep-host" })],
      }),
    );
    app.mount(mountTarget);

    const reg = getSpotlightClientTools();
    const toolNames = reg.listActiveDescriptors().map((t) => t.name);
    expect(toolNames).toEqual(
      expect.arrayContaining([
        "ep_inspect_page",
        "ep_switch_tab",
        "ep_close_overlay",
        "ep_set_filter_field",
      ]),
    );
    // Zero button-click tools exposed by default!
    expect(toolNames.some((n) => n.startsWith("ep_click_"))).toBe(false);

    const inspection = (await reg.execute("ep_inspect_page", {})) as {
      tables: Array<{ columns: string[]; previewRows: string[][] }>;
      buttons: { safeUi: string[]; gated: string[] };
    };
    expect(inspection.tables[0]).toMatchObject({
      columns: ["标段", "状态"],
      previewRows: [["二郎山隧洞", "正常施工"]],
    });
    expect(inspection.buttons.gated).toEqual(
      expect.arrayContaining(["删除标段", "提交审批"]),
    );

    const switchRes = await reg.execute("ep_switch_tab", {
      label: "投资概览",
    });
    expect(switchRes).toMatchObject({ ok: true, switchedTo: "投资概览" });
    expect(tab2Clicked).toBe(true);

    const filterRes = await reg.execute("ep_set_filter_field", {
      field: "标段名称",
      value: "二郎山",
    });
    expect(filterRes).toMatchObject({ ok: true, value: "二郎山" });
    expect(
      (container.querySelector("#filter-input") as HTMLInputElement).value,
    ).toBe("二郎山");
    expect(deleteClicked).toBe(false);

    app.unmount();
  });

  it("1.1 Zero-Config Lite Mode, Auto-Pinia, Plugins & Safe Table Row Actions: mounts without Pinia/config and operates el-table rows fail-closed", async () => {
    setActivePinia(undefined);
    expect(
      resolveSpotlightUiMode({
        projectId: "demo",
        serverUrl: "/spotlight-api",
      }),
    ).toBe("lite");
    expect(
      resolveSpotlightUiMode({
        projectId: "demo",
        serverUrl: "/spotlight-api",
        mode: "headless",
      }),
    ).toBe("headless");
    const pluginTarget: Parameters<typeof createSpotlight>[0] = {};
    voicePlugin().apply(pluginTarget);
    avatarPlugin({ deckKicker: "RESERVOIR" }).apply(pluginTarget);
    expect(pluginTarget.mode).toBe("full");
    expect(pluginTarget.avatarEnabled).toBe(true);
    expect(pluginTarget.voice?.enabled).toBe(true);

    const html = renderSpotlightMarkdownHtml(
      "### 水位统计\n<script>alert(1)</script>\n| 站点 | 水位 |\n| --- | --- |\n| 二郎山 | **128.5m** |",
    );
    expect(html).toContain("<h3>水位统计</h3>");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("<table>");
    expect(html).toContain("<strong>128.5m</strong>");

    let locatedRowId = "";
    let deletedRowId = "";
    const rows = [
      { id: "r1", name: "二郎山1号支洞", status: "施工中" },
      { id: "r2", name: "二郎山2号支洞", status: "完工" },
    ];

    const container = document.createElement("div");
    document.body.appendChild(container);

    const App = defineComponent({
      setup() {
        return () =>
          h("div", { class: "el-table" }, [
            h("thead", [
              h("tr", [h("th", "标段"), h("th", "状态"), h("th", "操作")]),
            ]),
            h("div", { class: "el-table__body-wrapper" }, [
              h(
                "tbody",
                rows.map((row) =>
                  h("tr", { class: "el-table__row", key: row.id }, [
                    h("td", row.name),
                    h("td", row.status),
                    h("td", [
                      h(
                        "button",
                        {
                          class: "el-button",
                          onClick: () => {
                            locatedRowId = row.id;
                          },
                        },
                        "定位",
                      ),
                      h(
                        "button",
                        {
                          class: "el-button el-button--danger",
                          onClick: () => {
                            deletedRowId = row.id;
                          },
                        },
                        "删除",
                      ),
                    ]),
                  ]),
                ),
              ),
            ]),
          ]);
      },
    });

    // Note: NO createPinia(), NO projectId, NO serverUrl, NO manual elementPlusAdapter()!
    const spotlight = createSpotlight({ mode: "headless" });
    const app = createApp(App);
    app.use(spotlight);
    app.mount(container);

    const cfg = getSpotlightConfig(spotlight.scope);
    expect(cfg.serverUrl).toBe("/spotlight-api");
    expect(cfg.projectId).toBeTruthy();

    const reg = getSpotlightClientTools(spotlight.scope);
    const ambig = await reg.execute("ep_table_row_action", {
      rowMatch: "二郎山",
      actionLabel: "定位",
    });
    expect(ambig).toMatchObject({ ok: false, ambiguous: true });

    const okLocate = await reg.execute("ep_table_row_action", {
      rowMatch: "二郎山",
      actionLabel: "定位",
      rowIndex: 1,
    });
    expect(okLocate).toMatchObject({ ok: true, clickedAction: "定位" });
    expect(locatedRowId).toBe("r2");

    const blockedDel = await reg.execute("ep_table_row_action", {
      rowMatch: "二郎山1号支洞",
      actionLabel: "删除",
    });
    expect(blockedDel).toMatchObject({ ok: false, blockedGated: true });
    expect(deletedRowId).toBe("");

    app.unmount();
  });
});
