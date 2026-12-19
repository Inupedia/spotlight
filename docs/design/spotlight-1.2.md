# Spotlight 1.2.0 通用前端 SDK 与多项目运行时设计

**状态**　开工建议稿，基于 `1.1.1`（`3ee0ea5`）。下文中的接口、命令和指标是 `1.2.0` 的交付约定，当前版本尚未全部实现。配套的[工程任务、验收矩阵与发布清单](./spotlight-1.2-delivery.md)可直接用于拆分工作。

## 1. 这次发布要解决什么

一个团队接入第二个项目时，应能复用发布版 SDK，只提供项目身份、已有业务能力和最少的状态说明。新增一个普通页面不需要维护 Agent 目录。新增一个受权限控制的动作能复用原有业务函数，并可看清它在什么条件下会被执行。

**统一交付一个版本。** 包含框架无关运行时、Vue / React / 原生 JS 可视接入、自动适配、构建期发现与审核、CLI、按需 UI、Server 多项目管理、Skill、工作流、协议优化、旧项目迁移和跨行业验证。所有模块使用同一个发布候选和正式版本号。先后顺序仅用于安排开发、联调与上线。

| 使用者 | 完成 1.2 后可做的事 | 最短路径 |
|---|---|---|
| 新接入的后台开发者 | 唤起命令面板，跳转已授权页面，读取允许展示的表格，切换标签或填写筛选条件 | 安装一个包，修改构建与应用入口 |
| 业务开发者 | 把已有查询、详情操作、实体目录提供给 Agent | 审核候选，或写一处显式绑定 |
| 自定义编辑器、大屏开发者 | 动态开放操作，等待异步渲染，关闭页面即撤销能力 | 组件内绑定已有状态和方法 |
| 项目管理员 | 管理提示词、知识、推荐问题、Skill、流程与工具策略，预览后发布或回滚 | 在管理端选择项目和修订版本 |
| SDK 维护者 | 用同一套测试判断多框架兼容性、接入成本、权限及启动开销 | 检查版本化测试报告和消费端构建产物 |

### 核心决策

1. **只向业务开发者解释三件事。** Context 表示允许分享的当前状态，Action 表示能执行的业务动作，Resource 表示可查找的业务对象。作用域、协议、缓存、审批和执行调度属于运行时职责。
2. **默认接入很短，深度能力明确授权。** 自动发现可以很广。可被模型看到并执行的集合必须来自受支持的基础适配器或审核过的业务绑定。发现、构建、激活、执行分别计量。
3. **具体行业只出现在项目配置、测试样例或兼容插件中。** 新能力合入通用层前，至少用两个业务语义不同的宿主说明其必要性。没有共性的业务操作留在宿主。
4. **一个版本交付，现有应用可逐项启用。** 旧导出和协议继续工作。开关用于渐进启用和回退，不能用默认关闭来代替交付或验收。

### 为什么现在值得做

| 已核对的 1.1.1 现象 | 1.2 对应处理 |
|---|---|
| [统一包根入口](../../packages/spotlight/src/index.ts)静态转出 Vue，框架无关客户端和 Vue 的工具执行后刷新逻辑存在差异 | 增加纯 `/core` 入口，所有框架共用运行时和执行链 |
| [编译器](../../packages/spotlight-client/src/vite/spotlightClientTools.ts)只识别部分固定调用形态，虚拟模块还会引用内部包 | 共用一份编译结果，公开入口可解析，未识别的绑定须给诊断 |
| [Vue 配置](../../packages/spotlight-vue/src/config.ts)存在施工进度专用回调，[元数据加载](../../packages/spotlight-vue/src/remote/meta.ts)绑定视频通道请求 | 通用快捷操作引用工具 ID，媒体能力独立启用，元数据分项目缓存 |
| [Vue 执行链](../../packages/spotlight-vue/src/remote/runPipeline.ts)每次工具完成后统一等待所有就绪条件 | 按动作前置条件与后置结果分别处理 |
| [Server](../../packages/spotlight-server/src/cli.ts)启动时加载一个 Project Pack，已有知识源、工具、提示词和可信清单 | 保留单项目部署，增加统一项目管理及按项目隔离的运行时 |

在地图项目做的两组对照说明了优先级。现用 `spotlightVitePlugin()` 提取 74 项，直接换成默认 `spotlight()` 得到 145 项，新增候选含 `getEnv`。另一次隔离构建保留 3 份相同 Skill，把 YAML 解析移到构建期后，静态 JS 从 54.3 降至 22.9 KiB gzip。该实验外置 Vue 和 Pinia，不含宿主代码和业务工具清单。两组结果均为设计依据，不能充当 1.2 的发布成绩。

## 2. 接入者会看到什么

### 2.1 最短接入

前提是有可访问的 Spotlight Server、已配置的项目和已有登录机制。默认使用同源 `/spotlight-api`，项目 ID 从显式配置、构建环境、包名依次解析。CLI 显示最终值，多入口不能唯一匹配时要求显式选择。本地命令默认离线并标注“项目未远端核验”，首次连接时核对服务端。新接入使用同源代理或短时用户令牌，不给浏览器配置管理凭据或长期服务端密钥。旧单项目显式 `apiKey` 或 `VITE_SPOTLIGHT_API_KEY` 保留兼容读取并给迁移提示，禁止在多项目模式中回退到该身份。

```sh
pnpm add @inupedia/spotlight
pnpm exec spotlight init --dry-run
pnpm exec spotlight init --apply
```

以下是 `init` 在标准 Vue + Vite 项目中生成的关键差异。手工接入者也可以直接写这几行。

```ts
// vite.config.ts
import { defineConfig } from "vite"
import vue from "@vitejs/plugin-vue"
import spotlight from "@inupedia/spotlight/vite"

export default defineConfig({
  plugins: [vue(), spotlight({ discovery: "reviewed" })],
})
```

```ts
// main.ts，在原应用 mount 前
import { createSpotlight } from "@inupedia/spotlight/vue"

app.use(createSpotlight({ activation: "on-demand" }))
```

Router 应先安装，或显式传入 `router`。SDK 按需加载样式。无需业务配置文件、全局 Store 导出、手动初始化 Markdown、生成绑定文件或常驻 Agent 页面。知识问答取决于已配置的知识源。通用 UI 适配器只操作当前应用根节点下有明确语义、可见且允许操作的控件。

React 使用同一个 Vite 插件，Provider 安装在原有 Router 内。没有 Router 的页面仍可使用问答、UI 与显式绑定。原生 JS 可省略构建插件，显式提供项目、服务地址及业务 Schema。

```tsx
import { SpotlightProvider } from "@inupedia/spotlight/react"

<SpotlightProvider activation="on-demand">
  <App />
</SpotlightProvider>
```

```ts
import { mountSpotlight } from "@inupedia/spotlight/vanilla"

const spotlight = mountSpotlight({
  root: document.getElementById("app"),
  projectId: "inventory",
  serverUrl: "/spotlight-api",
  activation: "on-demand",
})
// 应用销毁时调用 spotlight.dispose()
```

所有框架提供 `open()`、`close()`、`dispose()` 和同一套事件。`mode: "headless"` 只使用运行时，宿主负责自己的呈现、消歧和审批，未提供审批界面时受控动作拒绝执行。无 Vite 的项目支持预编译发布物和显式绑定，不承诺自动推导 TypeScript。

### 2.2 复用已有业务函数

优先复用 `@spotlight`、`defineSpotlightBindings`、`useSpotlight` 和 `useSpotlightResource`，不要求迁移到另一套 DSL。同一能力只选一种声明来源。

```ts
// spotlight.config.ts，可选
import { defineSpotlightBindings } from "@inupedia/spotlight/core"
import { findOrders, openOrder, submitOrder } from "./src/orders"

export default defineSpotlightBindings({
  findOrders: { description: "按条件查询订单", fn: findOrders, tier: "query" },
  openOrder: { description: "打开订单详情", fn: openOrder, tier: "navigate" },
  submitOrder: { description: "提交当前订单", fn: submitOrder, confirm: true },
})
```

编译器把可静态解析的函数引用转成按需导入，保留位置参数、对象参数、默认值和枚举。新 `reviewed` 模式中，`fn` 按原函数签名调用，`handler` 接收输入对象与执行上下文。老模式中对没有显式 Schema 且能静态解析的 `handler: archiveReport` 继续按原签名适配位置参数。迁移工具提示改用 `fn`，不能悄悄改变入参。没有插件时无法可靠推断位置参数，需显式 `params/schema` 和对象形式的 `handler`。运行时校验失败应指向绑定和字段。写入动作始终保留业务授权、确认、参数校验与禁止盲目重试的约束。

若函数原本只在页面内可用，例如打开当前选择的工单，可直接在组件内绑定。保留首参为工具表，避免旧项目中名为 `actions` 或 `resources` 的工具被当成配置字段。

```ts
// Vue 示例，工单列表组件内
useSpotlight(
  { openTicket },
  {
    enabled: () => permissions.canViewTickets,
    context: { tickets: () => ({ selectedId: selection.value?.id }) },
    ready: { detail: () => detailPanel.value?.mounted === true },
    effects: { openTicket: { waitFor: ["detail"], timeoutMs: 4000 } },
  },
)

// 在详情组件内随挂载注册，卸载时自动撤销
useSpotlight({ closeTicketDetail }, {
  enabled: () => permissions.canViewTickets,
  requiresReady: "detail",
})
```

这里假设列表在详情打开时仍保持挂载，详情组件与它共享应用作用域。跨路由销毁列表时，将共享就绪信号移到持久父级，并让导航动作等待目标页面信号。组件注册时声明状态、就绪信号和动作。`enabled` 统一控制本组可见性，组件卸载或条件变为假时撤销该组工具、状态和等待。`context` 是有名字的 JSON 投影，默认只提交显式字段。界面推荐问题按同一份快照匹配，避免重复读取多个 Store。React Hook 采用相同的动作表与选项，原生 JS 使用 `spotlight.register(actions, options)` 返回清理函数。`effects` 的键必须引用本组真实工具名，内部只保存本地执行信息。

```ts
useSpotlightResource("product", products, {
  description: "可售商品",
  key: "id",
  label: "title",
  aliases: "aliases",
  available: product => product.inStock,
  actions: {
    view: { description: "查看商品详情", handler: product => openProduct(product.id) },
  },
})
```

Resource 统一支持小型本地集合和异步分页搜索。匹配结果只给必要的 ID、名称、少量别名和可用状态。重名返回候选交给 `ask_user_question`，不可用、无权限或已删除时不调用处理器。执行前按稳定 ID 重新解析并复核权限。产品目录、设备目录和客户列表共享这一约定。保留 `defineResourceProvider` 的高级搜索、查询和动作能力。

### 2.3 自动适配的边界

| 适配器 | 开箱可交付 | 需要项目确认或绑定的部分 |
|---|---|---|
| Vue Router、React Router | 读取可导航页面，识别动态路由增删，跳转后核对实际落点和守卫结果 | 带必填参数、进入即写入、重定向链不明或授权不明的页面 |
| Element Plus、Ant Design、语义化 HTML | 读取允许范围内的可见行、筛选项和弹窗，安全切换 Tab、分页与显式筛选 | 提交、删除、导出、支付、批量操作、自由点击或输入即保存的表单 |
| Pinia、Redux、Zustand | 发现 selector、action 和类型候选，审核后读取最小投影并调用现有动作 | 任意 Store 全量快照、私有字段、权限判断、无法确定副作用的调用 |
| Axios、Fetch、OpenAPI | 构建期识别接口、参数、返回类型与已有调用点，生成候选和绑定预览 | 不拦截真实流量，不自动上传请求头，不根据 HTTP 方法推定业务安全 |
| 自定义组件、Canvas、WebGL | 复用已有函数、对象目录、组件作用域和就绪信号 | 业务对象如何解析、引擎状态如何切换由宿主实现 |

适配器在构建时按依赖选择，运行时按真实实例和根节点启用。Portal、Teleport 和多应用的浮层需显式归属。多候选先消歧，无稳定语义或控件歧义时停止执行。虚拟表格只报告可读行数和分页范围。凡有权限差异的动作都要在执行时调用原有业务校验。

## 3. 包边界与共享运行时

保持使用者只有一个直接依赖 `@inupedia/spotlight`。优先沿用现有六个包，将新框架入口作为统一包的独立构建入口，把共享运行时和 UI 子模块放在 `spotlight-client` 的独立导出下。框架、UI 库和插件使用可选 peer 与明确的子路径，避免原生 JS 项目被迫安装框架。若实现中新增独立发布包，必须同时更新版本、打包、镜像和发布清单。

| 公开入口 | 职责 | 依赖约束 |
|---|---|---|
| `/core` | Scope、绑定、资源、协议客户端、执行与取消 | 无 Vue、React、Pinia、DOM、Node、YAML 解析器 |
| `/vue`、`/react`、`/vanilla` | 安装、生命周期、刷新、作用域注入、框架特定订阅 | 不交叉导入框架，业务项目可只用其中一种 |
| `/ui`、`/plugins/voice`、`/plugins/avatar` | 框架无关的命令面板、流式输出、消歧、审批和独立扩展 | 首次使用相应功能才请求 JS 和 CSS |
| `/vite`、`/node`、`/protocol`、CLI | 编译、审计、构建元数据、类型与协议 | 编译代码禁止进入浏览器产物 |
| `.`、`/style.css` 和原有子包导出 | 兼容 1.1.1 的 Vue、样式、测试、组件及直接依赖 | 原有导入可继续运行，文档推荐独立入口 |

同步检查 `spotlight → spotlight-vue → vue` 的传递依赖，适配包的框架 peer 改为可选，Vue 专用入口在缺少实际框架时给出诊断。分别在干净 npm 和严格 pnpm 项目里验证安装树、类型解析和运行产物，不能只靠 tree shaking。

**核心依赖方向**　框架适配器与 UI 消费 Core 的事件和命令，Core 依赖 Protocol。Server 通过 Protocol 与客户端通信。Vite 产出描述符、加载器和静态配置，运行时按实例注册。现有 `createSpotlightAppClient`、`createClientToolRegistry`、`turnDriver`、`defineResourceProvider` 和 DSH 继续承担各自职责。

### 3.1 动态能力只维护一套逻辑

从 [dynamicScope.ts](../../packages/spotlight-vue/src/runtime/dynamicScope.ts) 抽离注册、撤销、合并、上下文、就绪和活跃集合计算。Vue 负责生命周期与 `nextTick`，React 负责提交后订阅与清理，原生 JS 接受显式刷新或宿主提供的完成信号。执行顺序如下。

1. 读取本次操作的上下文快照，合并已授权目录、当前挂载作用域、启用条件、用户权限和前置就绪条件，求出可用工具。
2. 校验输入和策略，必要时等待用户审批。真正执行前再次检查同一作用域、目标身份、权限、条件和批准的输入，审批期间页面变化不得绕过校验。
3. 调用真实业务方法。共享一个取消信号与截止时间。框架完成一次刷新后，仅等待该动作声明的后置条件。
4. 采集最新 Context 和活跃集合，回传结果、状态与集合变化。同一轮可以继续调用刚挂载的动作，刚关闭的动作必须立即失效。
5. 组件销毁、登录主体切换或应用卸载时清理监听器、注册、定时器、未完成请求和 UI。延迟返回的旧结果按实例和注册代次丢弃。

**注册与缓存。** 静态目录按实例绑定，旧全局自动注册仅保留兼容入口。全局唯一工具名用于协议，命名空间用于归类。手动绑定覆盖同名自动候选，两个显式定义冲突时报告双方位置。不同实例允许同名。异步调用始终显式携带 Scope，不从最近安装的应用猜测。资源绑定必须透传 `scope`、`enabled` 与 `requiresReady`。注册表变更批量提交，按目录修订缓存描述符与 Manifest，实时可见性仍逐次计算。

**异步语义。** `requiresReady` 表示执行前依赖，`waitFor` 表示动作启动后的完成条件。尚未注册、Promise 未结束或拒绝时不能当作已就绪。`ready` 支持布尔值、订阅式状态、Promise 和检查函数。优先订阅，必要时统一轮询。导航、UI 适配器与执行器共享一次等待，查询不等待无关组件。超时返回 `not_ready`、条件名、耗时及动作是否已经发出。写入已发出但结果未知时停止自动重试，提示核对。旧全局等待只在兼容模式保留。

### 3.2 按需 UI 与业务解耦

- 新模板使用 `activation: "on-demand"`。启动只安装作用域、必要适配器、快捷键和程序化打开入口。首次快捷键、按钮或语音唤起共用一个加载 Promise，保留第一次输入。加载失败允许重试，销毁后不得迟挂载。旧项目需要时保留 `eager`。
- 共享可视层使用独立 DOM 渲染和隔离样式，消费统一事件与状态。三个入口都支持键盘、焦点恢复、流式输出、中断、消歧与审批。Markdown 按首次内容加载。语音、手机配对、数字人分别按需引入。现有 Vue 自定义组件、Store 和样式以适配层保留，正常安装只挂载一个面板。
- 推荐问题从允许的上下文字段、优先级和默认值匹配。快捷操作引用已注册工具 ID，走同一执行与审批链。旧 `triggerProgressAction`、`triggerSimulationProgressAction`、特定场景字段和视频映射放入兼容模块。普通应用不请求视频接口，不依赖具体行业名。
- 缓存和持久化按服务端、租户、项目、登录主体与应用实例隔离。退出时终止旧请求、清理用户状态。没有可靠身份时仅用当前会话，禁止把旧的全局会话键自动归给下一位用户。

## 4. 自动发现、构建与 CLI

### 4.1 一份能力定义贯穿全链路

`scan`、Vite、`generate`、`verify` 和报告共用候选与绑定分析器。为每项记录来源文件、导出符号、稳定工具名、Schema、风险依据、作用域、加载方式和审核状态。编译只输出已接受的能力。对新模板，`@spotlight` 后的第一个标识符用作稳定工具名，描述放在上方 JSDoc 正文，避免把中文说明错误识别为工具 ID。构建产物与运行时按同一描述符生成，构建清单包含按组件动态开放的定义，执行函数只在浏览器中解析。

| 状态 | 处理规则 |
|---|---|
| 基础适配能力 | 仅开放显式支持的低风险操作。可信清单含适配器模板，运行时只缩小可见范围 |
| 未审核业务候选 | `scan` 显示来源、参数、副作用、置信依据与缺失项。默认不注册，不把候选上传给模型 |
| 已显式绑定 | JSDoc、集中配置或组件绑定经 Schema 和策略校验后进入清单。编译器保留真实生命周期 |
| 受控写入 | 标记 `mutate` 和确认要求，未确认、输入有变、策略拒绝或授权失败时调用数为零 |
| 环境、凭据、内部对象、危险操作或无法判定的引用 | 敏感对象排除。无法证明用途的候选留作审核，缺少有效 Schema 的显式绑定在严格构建中报错 |

**处理默认值冲突。** 新项目由 `init` 写入 `discovery: "reviewed"`，审核结果复用 `spotlight.config.ts`，无需独立白名单文件。旧版裸 `spotlight()` 的推断模式和 `spotlightVitePlugin()` 的显式模式在 1.2 分别兼容。升级报告展示两套集合的差异并提示迁移，不能把两个函数当同义词替换。敏感环境读取等明确禁止项对所有模式生效，生成逐项迁移诊断。新旧选项互相冲突时直接报配置错误。

**静态推导与加载。** 支持导入别名、跨文件类型、可选参数、枚举、对象、Store 方法与 JS 显式 Schema。无法推导的泛型、计算属性或运行时循环必须提示改为可解析的绑定或显式描述符。避免静默生成空输入。`useSpotlight` 的首参保持可分析的对象字面量。配置文件中的可拆分引用编译为动态加载器，无法拆分时列出静态引用链。懒加载处理器不得在实际模块未注册时递归调用自身。HMR 同步增、删、改，清理已删除项。

**Skill 编译。** 应用端默认只读取 `.spotlight/skills` 和兼容目录 `.inupedia/skills`，其它目录需显式配置。`skills/` 的历史审计兼容项单列，禁止自动打包开发助手技能。Vite 在 Node 端解析 frontmatter、校验工具引用、消除同名冲突并输出结构化数据。`loadBundledSkillsFromGlob` 留作兼容。Server 管理的 Skill 在浏览器端只保留必要索引。静态 Skill 正文变更必须触发版本更新，即使工具清单不变。

### 4.2 CLI 交互约定

| 命令 | 结果 |
|---|---|
| `spotlight init --dry-run` | 检测入口、构建工具、框架、现有绑定和包依赖。输出最小补丁、项目映射、可用能力及缺失项，无写入 |
| `spotlight init --apply` | 只应用预览中可确定的修改。重复执行差异为零。遇到多入口、未知包装或本地冲突，保留原文并给出候选补丁 |
| `spotlight scan --json` | 输出候选、来源与风险原因。标出可复用函数、缺失参数及需要宿主确认的权限 |
| `spotlight generate --review` | 展示按领域分组的候选，用户选中的绑定写入集中配置的受管区域。支持非交互选择清单。保留旧 `generate` |
| `spotlight verify --base <ref>` | 核对绑定、清单、权限及基线。增加 `--strict` 和 `--profile`，严格模式证据不足不能通过 |
| `spotlight report --base <ref> --json` | 分列现存接入量、首次差异、升级差异、宿主业务量、生成量、分阶段体积、真实加载链和未测项 |

新命令遵循同一 JSON 诊断格式，包含 `code`、`severity`、`source`、`reason`、`remedy`。以上命令只做本地分析与配置修改，不自动调用业务函数。管理操作单列为 `spotlight project list|validate|preview|publish|rollback`，显式指定管理基址、环境和项目，使用管理员会话或 CI 凭据。发布与回滚携带基准修订号，遇到冲突不自动覆盖。接入助手读取相同报告，提出补丁、回归用例和缺口，不另外维护扫描规则。前端开发联调通过公开导出和 SDK 统一解析助手共享 Vite、Vitest、类型检查路径，不再向每个宿主复制内部包的 dist 路径表。

## 5. Server 多项目管理与远程策略

### 5.1 保留单项目，增加多项目部署

沿用 [Project Pack](../../packages/spotlight-server/src/project.ts)、Provider Registry、RunManager、DSH、持久化会话和现有 SSE 事件。原 `SPOTLIGHT_PROJECT_CONFIG` 与 `/v1/*` 路径继续用于单项目。多项目模式使用项目注册表与网关，向客户端提供 `/projects/{projectId}/v1/*`，由认证身份解析租户。`serverUrl` 可以直接指向含项目路径的基址。

每个部署基址固定一个环境，管理页切换环境时切换目标基址。环境 ID 由服务端配置决定，参与发布指针、清单绑定、Skill、审计、会话与全部缓存键。环境不符的连接直接拒绝，禁止用请求体切换环境。每个项目有独立的 Project Pack、运行时、Provider、模型目录、语音和媒体配置、配额、会话存储与缓存。网关先验证主体与项目成员关系，再路由请求。URL、请求体、线程、工具会话和已认证项目必须一致。无项目参数的 SSE、审批、取消、语音和媒体也遵守同一规则。项目列表不能暴露无权限项目。一个项目启动失败不影响其他项目。

优先复用每个项目独立的实例和存储目录。对共享数据库中的键、索引、缓存和查询强制加入租户、项目和主体维度。属于单次页面实例的状态再带上实例 ID。`projectId` 和前端上报的 `memorySubjectId` 不充当授权凭据。使用共享服务凭据且没有可验证用户身份时，不开放用户级跨会话访问和代用户执行业务请求。

### 5.2 交付可操作的项目管理页和 API

管理端随 Server 提供需要单独授权的页面，宿主不引入管理代码。保留文件配置作为导入、导出和私有化部署路径。管理页与 CLI 使用同一套服务端验证和发布 API。导入只接收受限数据 Schema 和授权资源引用，严禁将上传内容直接交给支持本机文件读取、环境变量插值和动态模块导入的运维加载器。只读、编辑、发布与审计权限分开，管理员操作走独立授权。

| 页面 | 本版需验收的流程 |
|---|---|
| 项目与环境 | 创建、配置成员和环境、导入 Project Pack、绑定前端 build 与可信清单、停用和恢复 |
| Agent 与知识 | 编辑系统提示、模型选择、知识源引用、别名和上下文推荐问题，预览命中规则，测试连接 |
| 工具与权限 | 查看来源、输入、执行端、风险和当前激活原因，按角色禁用、加强确认或限制数据范围 |
| Skill 与流程 | 上传或编辑静态 Skill，检查依赖，配置有界步骤，使用隔离测试数据预演 |
| 版本与审计 | 显示差异、冲突、验证结果、操作人、变更理由、生效版本，发布、紧急停用及回滚 |

建议接口为 `/admin/v1/projects` 及项目下的 `draft`、`validate`、`preview`、`revisions`、`publish`、`rollback`、`audit`。编辑提交基准修订号，冲突返回 `409` 并展示差异。草稿必须先通过校验才允许发布。发布先创建不可变修订，再原子切换当前指针。回滚从旧内容生成新修订，保留完整审计记录。文件与管理端同时编辑时按修订号解决冲突，禁止静默互相覆盖。

普通规则变更从下一 Turn 生效。执行中的 Turn 固定启动时的版本。紧急禁用和权限撤销在下一次派发或审批回传前即时生效。客户端按修订号刷新展示元数据，离线时只使用既有有效的只读展示内容。规则更新不能扩大客户端编译允许范围、降低风险或注入执行代码。

### 5.3 Skill、流程与数据执行端

- 新增项目级 `skillsDir`、`workflows` 和 `policy` 配置，复用已有 `systemPromptFile`、`uiPromptsFile`、`trustedManifestFile`、`providers` 和 `module`。由平台运维部署可执行模块，网页只允许声明式数据以及已注册 Provider 和 Secret 的引用。凭据不返回浏览器，远程配置不能加载任意模块。
- 以 `projectId + skillId + revision` 管理项目 Skill。合并本地预编译和项目 Skill 时校验名称归一化冲突、依赖和授权。同名项目定义由 Server 控制，客户端不得按 Turn 覆盖。兼容无服务端 Skill 的旧包。独立更新正文即可使相关会话缓存失效。Skill 只描述流程语义，不能授予权限。
- 旧 `SpotlightSkill.workflow` 保留原有枚举。新增流程定义使用稳定步骤 ID，支持 `tool`、`ask`、`condition`、`finish`。参数只能从已声明的输入或上一步的受限字段映射，禁止任意脚本。发布时检查类型、可达性、依赖、环、最大步骤数和总时限。运行时复用 DSH、SSE、已有提问与审批。主动取消、拒绝、权限失效、就绪失败或超时后阻断依赖步骤。
- **示例**　查询客户 → 重名时询问 → 按选择的 ID 打开详情 → 查看合同。客户可来自 Server 查询，打开详情由宿主完成，合同工具必须等详情挂载并通过当前用户校验才能出现。若无权限，给出失败原因，后续步骤不得执行。
- 已有 API 能以当前用户权限执行、与页面无关且允许在 Server 访问的数据查询可以移到 Server。仅浏览器有授权上下文、依赖未保存表单或本地渲染的操作留在宿主。不得用共享管理员身份替代用户。跨端同名动作必须明确唯一执行端，禁止失败后换端重复调用。
- 浏览器工具、Server Tool、快捷操作和工作流共用执行策略。重点覆盖 [knowledgePlugin.ts](../../packages/spotlight-server/src/dsh/plugins/knowledgePlugin.ts) 中直接调用工具的路径。写操作须核对调用 ID、用户、目标、输入摘要和批准回执。拒绝、回执不完整、审批过期或输入改变时零调用。重连只重放事件，不重跑未确认结果的写操作。

## 6. 让每一轮只传必要的能力信息

保留 `spotlight.app/1`、`spotlight.capabilities/1` 与现有 HTTP + SSE 生命周期。通过 [lifecycle.ts](../../packages/spotlight-protocol/src/lifecycle.ts) 协商可选特性 `activeToolRefs`。在 [协议请求类型](../../packages/spotlight-protocol/src/index.ts) 中分别扩展 Turn 和工具结果。协议名与 npm 版本独立。

| 时点 | 建议数据 | 处理规则 |
|---|---|---|
| 初始化 | `toolManifest`、Skill 版本、构建标识、客户端能力 | Server 对照可信清单，返回 `capabilitySessionId` 对应的会话、接受的摘要、配置修订和支持特性。严格模式不接受未知工具 |
| 每轮开始 | 会话 ID、`scopeId`、`activeToolNames`、`revision: 0`、必要上下文 | 使用该轮完整的活跃名称快照。空数组明确表示没有活动工具。协商后缺少快照即拒绝或要求重同步 |
| 工具完成 | 结果、最新上下文、可选 `activeToolDelta` | 携带 `baseRevision`、新 `revision`、`add`、`remove`。同一原子更新中替换集合。无变化时省略差量 |
| 发生动态变化 | 受允许模板约束的 `updates` | 路由枚举可在已授权模板内变更。全新定义需重新注册并校验。风险、确认、重放和 Schema 禁止由客户端放宽 |
| 序号冲突或会话失效 | `ACTIVE_SET_STALE` 或会话过期，附当前修订 | 已确认的相同结果幂等应答，乱序或缺失请求活跃全量快照。重同步只重发状态或原结果。只有确定 Turn 尚未创建时才允许重新初始化后自动重试一次 |

每个活跃集合以会话、页面实例、Turn 和修订号为边界。多个工具并发完成时按同一队列提交快照，保留 `correlationId` 去重。新协议的 `activeToolNames` 与旧 `activeTools` 互斥。双端没有同时声明支持时，客户端继续完整传 `activeTools`。服务端还原并校验集合后才交给 [RunManager](../../packages/spotlight-server/src/runManager.ts)，防止缺失字段触发完整目录回退。[HostActionCoordinator](../../packages/spotlight-server/src/hostActionCoordinator.ts) 和客户端同步删除失效项，不能只向已知工具表追加。

服务端分开维护可信定义、Skill 依赖索引和当前可派发集合。前两项只提供描述和依赖，不能赋予当前执行权。所有派发、重发及审批返回都要先检查可派发集合，空集拒绝全部。用户手动离开页面时本地立即撤销，下一次同步前即使收到旧请求也必须拒绝。

工具结果应答增加 `acceptedRevision`。新协议下提供 `POST /v1/turns/{turnId}/active-tools` 重同步，提交 `scopeId`、`baseRevision`、`revision` 和完整 `activeToolNames` 快照及必要的受限模板更新。冲突返回 `409` 与服务端当前修订，客户端重新读取当前页面后再提交。按 `turnId + correlationId` 记录结果接受状态，重复提交相同结果返回原应答，不重复消费或执行。矛盾结果明确报冲突。能力会话失效且执行结果无法确认时暂停该轮，禁止新建 Turn 自动重放。

Manifest 缓存键至少覆盖服务、租户、项目、主体、构建、目录版本、Skill 版本与配置修订。缓存描述符和初始化请求，不缓存最终权限判断。服务端保有 Thread 上下文时，正常 Turn 只提交必要增量。旧协议或恢复场景按需补发有界历史，跨版本回归验证连续指代与记忆开关。

**验收示例**　详情关闭时活跃集合为 `[openTicket]`，打开后成为 `[openTicket, closeTicketDetail]`，关闭后再回到 `[openTicket]`。三步可在同一轮发生。旧事件重放、其他标签页、旧修订和已撤销权限都不能让 `closeTicketDetail` 重新生效。

## 7. 本版边界和完成条件

1. 构建工具、共享运行时、管理页、跨框架可视接入和协议优化都在 `1.2.0` 同批验收。项目可继续使用单项目部署、自定义 UI、文件配置和旧导入路径。
2. SDK 不接管业务权限，不推断任意页面的全部业务语义，不提供任意 DOM 点击、任意网络调用或远程脚本执行。宿主无需为接入重写原有 Router、Store、Service、渲染器或数据模型。
3. 具体行业操作、项目视频资源优化和业务数据清洗留在消费项目。地图用作兼容及压力验证，不能决定 SDK 的默认字段、推荐词、工具名或协议。
4. 发布前必须见到打包产物、独立消费端、跨框架语义一致性、混合版本、真实业务验证和回滚记录。详细范围以[工程验收清单](./spotlight-1.2-delivery.md)为准。
