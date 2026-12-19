# Spotlight 1.2.0 工程任务与发布验收

[产品范围与技术契约](./spotlight-1.2.md) · 基线 `1.1.1` · 本文所有任务属于同一个 `1.2.0`，勾选代表验收已有证据。当前为计划，未勾选项均未验收。

## 1. 开工顺序

**开工第一件事是固定失败用例和旧版行为。** 用当前已发布包建立能复跑的对照宿主。先做一条跨框架完整操作，跑通后再扩展适配器。示例用普通工单系统，避免核心被某个行业模型绑住。

> 用户输入“打开研发部上周的待办工单”。筛选列表 → 同名工单要求选择 → 打开详情 → 详情完成渲染后新增局部工具 → 关闭后局部工具消失 → 尝试提交时要求确认 → 拒绝后业务状态不变。切到另一账号或另一项目，上一条会话、建议、工具和权限均不可见。

这里的提交动作放在列表的独立审核入口，确保关闭详情后仍有可测试的写操作。Vue、React、原生 JS 和无 UI 客户端共用同一份动作、数据与事件断言。无 UI 客户端使用测试审批回调，并单测无回调时拒绝。真实模型验证和确定性回归分开记录。

| 开发批次 | 并行内容 | 合入条件 |
|---|---|---|
| A 基线与契约 | T01–T03，固定用例、协议、公开 API、打包边界 | 消费示例、失败用例、兼容矩阵和 Schema 可供各组独立开发 |
| B 共享能力 | T04–T11、T15–T16 可按依赖并行。先用契约替身连通各层 | 三端能跑通工具的打开、激活、关闭。构建与服务端使用同一目录 |
| C 完整产品 | T12–T14、T17–T20。管理页与工作流可先按已冻结接口并行 | CLI、UI、协议与管理端联调，完成故障与回滚演练 |
| D 同版验收 | T21–T24，迁移、跨行业验证、文档与发布演练 | 同一个候选提交、同一组包与镜像通过下文门禁 |

每项由对应模块负责人维护契约及测试。共享的 `package.json`、协议类型、公共 exports、锁文件和发布脚本各指定一名合入负责人。并行组不分别改写同一协议结构。新增独立逻辑优先拆分单一职责模块，尤其是现有 Vite 编译器、扫描器和 `runPipeline.ts`。

## 2. 可派发的工作清单

脚本、文档与测试路径相对仓库根目录。包路径在 T01–T04 中包含 `packages/`，从 T05 起省略此前缀。表中“新增”表示拟建文件或目录，其余路径用于定位现有代码。任务 ID 表示依赖，无优先级降档。

### A　测试、协议、包边界

| 任务 | 前置 | 改动与复用位置 | 完成证据 |
|---|---|---|---|
| □ T01 冻结基线 | 无 | `packages/*/tests`，新增 `benchmarks/consumers/`。固定旧包、宿主版本、入口、动作与授权数据，保存接入前、1.1.1、1.2 三种变体 | 同一操作可复跑。新增复现用例覆盖全局等待、作用域泄漏、扫描扩大、旧报告漏计和单包安装 |
| □ T02 公共契约 | T01 | `packages/spotlight-protocol/src/{capabilities,lifecycle,index,toolResults}.ts`，`packages/spotlight-client/src/{expose,clientTool}.ts` | 正负请求样本覆盖旧版全量、新版快照与差量、取消、审批、重同步。工具名叫 `actions` 的旧代码仍能编译 |
| □ T03 独立入口 | T01 | `packages/spotlight/{package.json,tsconfig.json,src/}`，`packages/spotlight-{client,vue}/package.json`，`packages/scripts/verify-package-exports.mjs` | 编译三种接入示例，检查 JS、类型和 CSS 导出。Core 无框架依赖，React 无 Vue 依赖，纯 JS 无强制框架 peer，旧入口继续存在 |

### B　共享运行时、构建和框架

| 任务 | 前置 | 改动与复用位置 | 完成证据 |
|---|---|---|---|
| □ T04 共享 Scope | T02 | 从 `packages/spotlight-vue/src/runtime/dynamicScope.ts` 抽到 `packages/spotlight-client/src/runtime/`（新增）。提取工具注册、Context 合并、失效通知和清理 | 同页双应用同名动作隔离，先卸载旧注册不能删除新注册。目录未变时不重复构建 Manifest |
| □ T05 统一执行 | T04 | `spotlight-client/src/{appClient,turnDriver,clientTool}.ts`，`spotlight-vue/src/remote/{runPipeline,hostToolRunner}.ts` | 核心客户端和 Vue 使用相同的执行后刷新钩子。权限变化、取消和过期结果不会执行陈旧动作。所有端同一轮解锁或撤销工具 |
| □ T06 就绪与资源 | T04–T05 | `spotlight-client/src/resourceProvider.ts`，`spotlight-vue/src/composables/useSpotlight*.ts`，`spotlight-vue/src/createSpotlight.ts` | 异步前置与后置分开，超时、拒绝、取消、卸载均可测。无关查询不等引擎。资源传递 Scope 与依赖，重名和不可用项不误执行 |
| □ T07 发现与审核 | T02 | `spotlight-client/src/node/scanner/projectScanner.ts`，新增候选分析、审核与副作用分类子模块 | Router、Pinia、Redux、Zustand、Axios、Fetch、OpenAPI 产生有出处的候选。未审核业务函数、环境读取和不明确写操作均不进入新模板的运行时清单 |
| □ T08 Vite 产物 | T03、T07 | `spotlight-client/src/vite/{index,spotlightClientTools}.ts`，`spotlight/src/vite.ts` | 统一包生成代码使用公开入口，旧插件保留兼容路径。跨文件 Schema、局部工具、配置懒加载、HMR 删除、旧新默认模式差异有快照 |
| □ T09 Skill 预编译 | T08 | `spotlight-client/src/{skills,skillServiceStandard}.ts`，`spotlight-client/src/node/capabilities/skillScanner.ts` 和 Vite 虚拟模块 | 3 份应用 Skill 的名称、依赖、内容等价，旧源路径可追溯。普通入口无 YAML。技能正文独立变化可失效。开发助手技能不会进入浏览器 |
| □ T10 Vue 适配层 | T03–T06 | `spotlight-vue/src/{plugin,createSpotlight,mountShell,config}.ts`、`composables/`、`remote/meta.ts`、`session/`、`store/` | KeepAlive、HMR、多挂载与卸载清理通过，恢复 Router 观察器。无 Pinia 的新接入可用。旧 Vue Store、快捷操作、插槽和样式保留兼容回归 |
| □ T11 React 与原生适配层 | T03–T06 | 新增 `spotlight/src/react/`、`spotlight/src/vanilla/`。React 提供 Provider、Hook、Router 连接。原生提供挂载、注册、刷新和清理 | React StrictMode 重挂载不重复注册，原生页面销毁后监听器为零。无 Vite 显式 Schema 用例通过，与 Vue 执行事件一致 |

### C　用户界面、自动接入与 Server

| 任务 | 前置 | 改动与复用位置 | 完成证据 |
|---|---|---|---|
| □ T12 共享可视 UI | T03、T05、T10、T11 | 新增 `spotlight-client/src/ui/`，复用 `spotlight-vue/src/components/` 的行为契约和 `avatar/` 能力，建立可独立加载的 UI 与插件入口 | 三端都有真实命令面板、步骤、流式文本、键盘、消歧、审批和取消。首键只处理一次。首次加载失败可重试。语音、配对与数字人分开验证 |
| □ T13 适配器 | T06、T08、T10、T11 | 从 `spotlight-vue/src/adapters/elementPlusAdapter.ts` 复用语义解析与限制，新增共享 HTML、Ant Design 和各框架连接层 | 延迟路由、路由拒绝、同名 Tab、分页、筛选、Portal、虚拟表格、隐藏及禁用控件通过。未知写入和表单提交零自动调用 |
| □ T14 CLI 与接入助手 | T07–T09、T13 | `spotlight/src/cli.ts`、`spotlight-client/src/node/`、`skills/spotlight-integrate/`。实现 init、候选审核、统一开发解析助手与诊断 | dry-run 无写入，apply 重跑零变化，冲突只给补丁。支持 monorepo 多入口。已有 BOM、换行和用户修改不变。CLI 与助手生成同一能力清单 |
| □ T15 项目隔离 | T02 | `spotlight-server/src/{project,cli,contracts,auth,server,durableState,runManager}.ts`，`memory/`、`voice/` | 新旧部署并行可用。两个项目同名线程、工具和不同用户之间，SSE、审批、模型、缓存、知识与媒体均隔离。单项目异常不拖垮其他项目 |
| □ T16 协议协商 | T02、T04、T05、T15 | `spotlight-client/src/appClient.ts` 和 `spotlight-server/src/{server,trustedTools,hostActionCoordinator,runManager,lifecycleAdapter}.ts` | 同一会话缓存去重。快照、移除、空集合、路由更新、乱序、丢包、会话过期、SSE 重连与老版本回退通过。活跃列表失配时无额外执行 |
| □ T17 项目管理 API | T15 | 新增 `spotlight-server/src/admin/`，复用 Project Pack 与 Provider 注册，增加草稿、修订、审计、权限和发布服务。与 T14 共用 CLI 入口，增加 `spotlight project` 管理命令 | 创建项目、环境、允许的 Provider、绑定 Manifest、预演、发布、回滚完整闭环。并发编辑返回冲突。低权限账户无法发布 |
| □ T18 Skill 与流程 | T05、T09、T15–T17 | `spotlight-server/src/{skills,policy,safety}.ts`，`dsh/plugins/{skillProviderPlugin,knowledgePlugin}.ts`，新增 `workflows/` | 项目 Skill 不被 Turn 覆盖。可运行查询、询问、条件、浏览器步骤与结束。循环、隐式越权、非法输入阻断。用户拒绝后没有后续写入 |
| □ T19 项目管理页面 | T17–T18 | 新增 `spotlight-server/admin-ui/`，接入构建及 Dockerfile，独立于业务 SDK | 两个项目实际走通编辑、预览、差异、发布、停用、恢复、回滚。更新提示词和 Skill 后前端不重发。页面资源不进入宿主包 |
| □ T20 成本报告与观测 | T08、T12、T14、T16 | `spotlight-client/src/node/scanner/`、`spotlight/tests/lightweightBudget.test.ts`、`scripts/test-pipeline.mjs` | 同一报告展示接入量、构建来源、分阶段网络、耗时、工具可用原因和审批结果。证据缺失标未知。诊断不含用户原文、令牌和完整业务数据 |

### D　同一候选版本的验收

| 任务 | 前置 | 改动与复用位置 | 完成证据 |
|---|---|---|---|
| □ T21 宿主回归 | T10–T20 | 统一 `benchmarks/consumers/` 与 `skills/spotlight-integrate/benchmarks/` 索引，固定提交和数据 | 第 3 节的独立消费项目与跨行业基准给出分层结果，真实地图迁移由 T22 补齐。确定性回归、真实模型、真实 UI 与状态变更分别有证据 |
| □ T22 旧项目迁移 | T21 | 对已授权的消费仓库独立分支提交迁移补丁。SDK 仓库只保留脱敏的契约与回归用例 | 先只升级版本，再迁移新模式。两次独立记录。无无意新增或消失的工具，既有语音、地图和审批用例通过 |
| □ T23 文档与包交付 | T14、T19–T22 | `README.md`、`packages/README.md`、各包 README、`docs/`、`skills/spotlight-integrate/`、`packages/scripts/`、`scripts/set-release-version.mjs`、`.github/workflows/` | 快速开始可直接复制，子路径、推荐模式、单项目和多项目部署、真实支持范围统一。独立压缩包与镜像验收通过 |
| □ T24 发布演练 | T21–T23 | `scripts/test-pipeline.mjs`、`.github/workflows/{ci,release,publish-server-image}.yml`、`packages/spotlight-server/Dockerfile` | 使用同一候选物完成混合版本验证、灰度、故障注入和回退演练，留存证据后统一发布 |

## 3. 版本门禁与证据

### 3.1 六类独立消费项目

基准宿主先实现正常业务功能并保存无 SDK 版本。所有变体使用同一数据、功能清单、构建参数和浏览器版本。每个框架至少有一个跑真实组件的项目，不能只在内部模块上做单元测试。

| 宿主 | 必测操作 | 建议手写接入上限 |
|---|---|---:|
| Vue + Element Plus 后台 | 动态路由、读表格、分页筛选、重名 Tab 消歧、禁止提交 | 10 行 |
| React + Ant Design 后台 | 工单端到端、严格模式重挂载、Portal 与应用隔离 | 10 行 |
| 原生 JS 页面 | 无框架可视唤起、显式 Schema、挂载销毁、双实例隔离 | 15 行 |
| 电商应用 | 商品搜索、重名选择、缺货阻断、购物车写入确认及取消 | 50 行 |
| 数据大屏 | 过滤联动、异步图表、未就绪不阻塞其他查询 | 100 行 |
| GIS / BIM 示例 | 切换场景、打开实体、异步引擎、跨组件撤销、媒体按需加载 | 300 行 |

前两个后台的 10 行只覆盖开箱路径。工单示例的业务绑定另报实际行数，禁止通过删掉业务验收来压低成本。GIS 示例上限用于固定样例，真实地图项目按其完整 74 项基线独立报告。

**接入量算法。** 保存三个 Git 树。未接入 → 1.2 衡量首次成本，1.1.1 → 1.2 衡量升级成本，同时扫描现存所有接入点。统计入口、构建配置、专属绑定、状态投影、注解、样式接线和联调配置的非空手写行。另列总增删行、业务文件数、自动生成行、Skill 文字、服务端配置与部署脚本。原本已有且独立于 SDK 运行的业务逻辑不计专属行。混合文件由差异与 AST 归类，归属不明的列出供复核，不能按目录整包豁免。生成代码被手工改写后计入手写量。

所有基线记录提交、依赖锁文件摘要、SDK 版本、构建标识、Manifest 来源与工具名。无 Git 基线、构建与源码版本不一致或只有历史 dist 时标记 `UNKNOWN`。严格报告不能以 AST 命中数代替 Git 差异，不能把没有证据写成 0。

### 3.2 包、性能与传输

| 项目 | 验收办法 | 建议门槛 |
|---|---|---|
| 真实单包接入 | 所有拟发布包先 pack 到隔离测试源。全新项目只声明统一 SDK 与宿主本来的依赖。npm 和严格 pnpm 各装一次，禁用工作区链接、内部别名及项目外路径 | 安装、类型检查、生产构建和浏览器启动均通过。Core 和原生 JS 不要求安装前端框架 |
| 冷启动 | 同一空白 Quick 宿主，在登录到可交互且静置 5 秒的区间，对照无 SDK 变体，统计所有已下载 JS 的 gzip 增量 | 目标 ≤ 20 KiB，发布上限 25 KiB。SDK 的初始化、元数据、模型、语音与业务请求为 0 |
| 首次唤醒 | 触发快捷键，直到面板可用并显示首个 Markdown 示例，计算含冷启的累计 JS 增量 | 默认 Lite ≤ 50 KiB gzip。普通应用不请求视频、语音、Avatar 和编辑器。CSS、字体与按需插件单列 |
| 主线程与交互 | 固定 CI 机器和浏览器，冷缓存运行至少 30 次。记录安装同步段、首键到可输入、首次工具调用的 P50 / P95 | 默认可视模式同步安装 P95 ≤ 30 ms。首键不丢失，单次唤起只加载一套 UI |
| 懒加载 | 扫描 Vite 模块图和 Chromium 的实际请求，包含 preload、共享块、启动即动态导入、CSS 及内联资源 | 单纯注册不会额外拉入 GIS、视频或重型业务模块。所有提前加载都给出引用链 |
| 每轮成本 | 同一固定问题、工具与页面状态，分别记录初始化、Turn、工具结果、恢复字段的原始和实际传输字节 | 协商后静态描述符不重复发送。未变化步骤无增删内容。状态相同不得重建同一份 Manifest |
| 特性插件 | 分别触发语音、配对、数字人，模拟拒绝、网络失败、快速开关及应用销毁 | 特性独立加载、可重试，未启用特性不产生请求。卸载后没有残留监听器、音频或计时器 |

预算报告同时展示 SDK 默认成本、宿主新增数据和完整项目增量。按实际文件内容去重，以同样的压缩参数计量，不依赖文件名猜测。无法拆清的共享块保留在项目增量中。已有 `lightweightBudget.test.ts` 的文件名统计和 headless 同步测量只能作为补充。

### 3.3 协议、权限与生命周期

| 用例 | 明确的通过条件 |
|---|---|
| 1.1.1 客户端 → 1.2 Server | 旧初始化、完整描述符、Skill、审批、SSE 与会话恢复可用。旧项目无需开管理端 |
| 1.2 客户端 → 1.1.1 Server | 无新特性声明时只发兼容载荷。依赖新能力且不能保证等价行为的动作显示不可用，不放宽权限 |
| 1.2 双端 | 显式空集、动态增删、重复回执、逆序、旧标签页、路由变化、会话过期均有断言。可信但未激活的动作零执行 |
| 1.1.1 双端对照 | 固定旧包作为回归对照，保存已有问题和行为，避免把预期修复误判成回归 |
| 调用边界 | 拒绝、过期、输入变更、摘要不符、伪成功回执、掉线、跨用户或跨项目审批均零未经授权的调用。已发出且结果未知的写入无自动重试 |
| 并发与销毁 | 用户在审批中切页、同名工具重新注册、插件延迟返回、取消后又重连，旧操作不能作用于新目标 |
| 数据与管理 | 两个环境各有同名项目，两个项目各有同名用户和工具。验证 Thread、能力会话、记忆、模型、媒体、日志、审计、策略和修订互不串用 |
| 版本与流程 | 编辑冲突可见，坏配置发布失败且线上版本不变，工作流有界，拒绝后停止，撤权即时生效，回滚后的新 Turn 使用恢复版本 |

结构化诊断最少记录项目、环境、构建、配置修订、脱敏关联 ID、阶段、耗时、候选 / 授权 / 活跃数量、错误码和重试决策。提供“为什么不可用”的本地诊断，区分未绑定、未授权、未挂载、未就绪、等审批、旧版本不兼容与网络失败。日志和报告不输出原始请求头、凭据、个人记录或完整用户问题。

### 3.4 真项目与跨行业验证

沿用 [跨行业基准](../../skills/spotlight-integrate/cross-industry-benchmark.md) 的 ERP、CRM、OA、MES、资产管理，以及医院、图书馆回归。与[另一份验证清单](../../skills/spotlight-integrate/benchmarks/cross-industry-validation.md)合成版本化索引，保留不同宿主来源、提交和测试级别，不用更简单的项目替换失败案例。

对每个项目分别标明源码审计、Core 执行、真实 UI、真实 Server 与模型、真实宿主数据回读五列。真实模型按每个宿主覆盖查询、找对象、参数缺失、重名、多轮指代、角色限制、审批及状态转换等类别，报告样本数、分子、分母和逐类失败。沿用路由、工具、参数、澄清和安全端到端成功率各 ≥ 95% 的目标，未授权执行必须为 0。真实写入用独立测试环境和可恢复数据，前后回读确认。

状态仅用 `PASS`、`FAIL`、`BLOCKED`、`NOT RUN`，注明原因和证据位置。每个承诺的集成范围必须有相应验证。六类独立消费端、混合版本、地图真实迁移和跨行业源码及语义基准必须通过。可复现启动的真实宿主必须做状态回读。外部环境确实不可用时保留阻塞记录，禁止用模拟成绩替换或声称该环境已通过。

## 4. 旧项目迁移与回滚

### 4.1 引大济岷回归顺序

原消费项目提交 `6cc221b8`。旧 dist 标记 `b8913cb6`，需在固定提交重新构建，保存依赖版本与产物。此前清单有 37 个注解、35 个组件或条件工具、2 个 Resource 工具，合计 74 个。清单总量与运行时活跃数分开核对。

1. **原样升级。** 保留旧插件、导入、配置、语音和样式，先验证只换版本时的旧行为。保存工具名、输入 Schema、风险、审批、作用域以及前后端约定。
2. **收拢依赖。** 用公开入口和统一解析助手替换直接引用、Vite / Vitest / TS 路径表。确认测试和自定义组件有公开等价入口后，再移除多余直接依赖。清理无参数 Markdown 初始化。
3. **减少静态依赖。** 将 `src/project/agent/runtime/navigation.ts` 的状态读取与动作导入拆开。`src/service/spotlight.ts` 直接复用现成上下文。替换运行时 Skill 解析，保留三份业务 Skill 的语义。调整 `vite.config.ts` 全 SDK 强制合包及兜底 vendor 规则，检查真实加载图。
4. **减少重复声明。** 局部工具、推荐问题、Ready 条件复用已有页面状态。逐一核对原 5 处等待的前后置语义。进度面板的“打开”操作重复执行保持开启，用户主动切换另保留 toggle 行为。渲染失败不得报告成功。
5. **逐项审核。** 切换到 `reviewed` 前输出新增和移除项，保持原业务名称与权限。对照角色、路由、图层、BIM、视频同名、隧洞、泸定、语音和面板开关。新增通用适配器工具与 74 项业务清单分开报告。

地图主包里的 16 张 Base64 海报单列为宿主优化。`main.ts` 和 `addVideo.js` 都会引入视频目录，应从数据源拆分轻量元数据与海报 URL，检查播放器实际取图。此前只在内存剔除字符串估算约 3.13 MiB gzip，不能计为 SDK 节省量。

### 4.2 同版本发布顺序

- **候选固化。** 版本号、包清单、Git 提交、依赖锁、Manifest、目录和镜像摘要写入同一发布记录。当前版本脚本、smoke、npm 发布与 Dockerfile 各自引用包列表，统一来源并校验无漏包。确认 Server 镜像含管理页、静态资源及运行时所需配置。
- **兼容数据。** 先备份并验证恢复。持久化变更采用可回退的增量字段或独立存储，旧数据缺少可信主体时要求重建能力会话，禁止猜测归属。旧版读写路径在回退演练完成前保留。不要让新旧实例并发写入不兼容的状态目录。
- **演练。** 先部署兼容 Server，验证旧客户端。再切换样例和试点项目，分别启用差量协议、按需 UI、项目策略和管理发布。验证旧 build 与新 build 并存。线上模型调用与写操作只使用已授权环境。
- **一次正式发布。** 使用同一候选验证过的不可变产物。npm 依赖按拓扑顺序发布到候选标签，镜像先使用版本标签。所有安装和健康检查通过后统一切换正式标签。`release.yml` 必须调整当前逐包直接发布 `latest` 的顺序，独立镜像工作流遵守同一校验。部分失败时停止切换并按发布记录恢复标签。
- **故障回退。** 发生越权、跨项目泄漏、重复写入或工具错误激活时立即停用受影响能力，冻结相关工作流和发布，保留脱敏证据。客户端可回到旧插件、旧 UI 和全量协议。项目策略切回上个有效修订。必要时恢复旧前端、旧可信清单及 Server 镜像的匹配组合。已安装的精确 npm 版本需同步回退宿主锁文件和构建，单改标签不会更新已部署前端。业务写入结果单独核对。

## 5. 实施验证入口

已在 `1.1.1` 工作区（`3ee0ea5`，Node 22.22.2、pnpm 9.15.9）合并执行下方五条 Vitest 命令所列的 12 个测试文件，54 项通过。使用已有 dist，未执行全量流水线。该结果仅作为开发起点，新增能力需另行验收。

现有命令可按改动范围选择。基于 dist 的测试需要先有相应最新构建。修改协议与共享运行时后优先跑对应测试，集成候选统一执行全量门禁。

```sh
pnpm exec vitest run packages/spotlight-protocol/tests/lifecycle.contract.test.ts packages/spotlight-protocol/tests/capability-security.contract.test.ts
pnpm exec vitest run packages/spotlight-client/tests/acceptance10Client.test.ts packages/spotlight-client/tests/clientToolVite.test.ts packages/spotlight-client/tests/appClient.test.ts
pnpm exec vitest run packages/spotlight-vue/tests/acceptance10Vue.test.ts packages/spotlight-vue/tests/minimalSdkL0L3.test.ts
pnpm exec vitest run packages/spotlight-server/tests/acceptance10Server.test.ts packages/spotlight-server/tests/runLifecycle.test.ts packages/spotlight-server/tests/durableState.test.ts packages/spotlight-server/tests/project.test.ts
pnpm exec vitest run packages/spotlight/tests/lightweightBudget.test.ts
pnpm test:ci
```

现有 [test-pipeline.mjs](../../scripts/test-pipeline.mjs) 只串联 build、smoke、typecheck、unit。1.2 需新增隔离安装、浏览器、管理发布、跨版本和回退任务。每次 PR 运行可复现的确定性门禁。依赖完整 Git 历史的审计在 CI 中拉取指定基线。真实模型和外部项目在授权环境运行，将同一候选的证据关联到正式发布。缺失必要证据不得自动发布。

**交付物清单**　统一 SDK 包与兼容包、Server 及管理页镜像、协议样本、CLI、六类消费项目、跨行业报告、旧项目迁移差异、用户指南、部署指南、回滚手册和验证记录。每项记录产物位置、提交、版本、执行时间、通过范围和未通过项。版本统一为 `1.2.0`。
