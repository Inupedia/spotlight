import { defineTool, type ClientTool } from "@inupedia/spotlight-client";
import type { SpotlightRuntimeAdapter } from "../createSpotlight.js";

export interface ElementPlusAuthorizedAction {
  /** Exact visible button text to authorize (e.g. `"导出报表"`, `"刷新列表"`). */
  label: string;
  /** Optional semantic description shown to the DSH Agent. */
  description?: string;
  /** Require interactive user approval before clicking (recommended for any write/export). */
  confirm?: boolean;
}

export interface ElementPlusAdapterOptions {
  /** Allow setting non-password filter/search input fields (`el-input`). Defaults to `true`. */
  allowFormFill?: boolean;
  /** Allow triggering safe non-gated read/navigation row buttons inside `<el-table>` (`查看详情`/`定位`/`预览`). Defaults to `true`. */
  allowSafeTableRowActions?: boolean;
  /** Max preview rows returned from visible `<el-table>` inspection. Defaults to `8`. */
  maxTablePreviewRows?: number;
  /**
   * Explicit allowlist of `<el-button>` actions Spotlight is permitted to click.
   * By default (`[]`), NO gated/mutating `<el-button>` business action can be clicked
   * automatically (`未授权写入操作 = 0`), while safe UI navigation (`el-tabs`, `el-dialog`
   * close, `el-table` read inspection & safe row view/locate actions, filter inputs)
   * works out of the box with zero `.vue` file edits.
   */
  allowActions?: ElementPlusAuthorizedAction[];
  /** Marker set when auto-attached by `createSpotlight()` zero-config defaults. */
  onlyWhenPresent?: boolean;
  /** Optional root CSS selector scoping inspection (defaults to the current Vue app's mounted root container). */
  rootSelector?: string;
  /** Internal/standalone fallback root container when `rootSelector` is not provided. */
  rootElement?: ParentNode | null | (() => ParentNode | null);
}

const GATED_BUTTON_PATTERN =
  /删除|移除|清空|作废|退回|驳回|提交|保存|新建|创建|修改|编辑|付款|支付|打款|转账|审批|审核|发布|下线|重置|注销|解绑|delete|remove|drop|wipe|submit|save|pay|transfer|approve|reject|publish/iu;

function isInsideSpotlightUi(el: Element): boolean {
  return Boolean(
    el.closest(
      '[id^="inupedia-spotlight-root"], [data-spotlight-root], .thinking-bar',
    ),
  );
}

function isElementVisible(el: Element): boolean {
  if (!(el instanceof HTMLElement)) return true;
  if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
  const style =
    typeof window !== "undefined" ? window.getComputedStyle(el) : null;
  if (style && (style.display === "none" || style.visibility === "hidden")) {
    return false;
  }
  return true;
}

function resolveRoot(
  rootSelector?: string,
  rootElement?: ParentNode | null | (() => ParentNode | null),
): ParentNode | null {
  if (typeof document === "undefined") return null;
  if (rootSelector) {
    return document.querySelector(rootSelector);
  }
  const explicitRoot =
    typeof rootElement === "function" ? rootElement() : rootElement;
  if (explicitRoot) {
    return explicitRoot;
  }
  return document.body;
}

function describeElementContext(el: Element, boundary?: ParentNode | null): string {
  let cur: Element | null = el.parentElement;
  while (cur && cur !== boundary && cur !== document.body) {
    const dialogTitle = cleanText(
      cur.querySelector(
        ":scope > .el-dialog__header .el-dialog__title, :scope > .el-drawer__header .el-drawer__title, :scope > .el-card__header",
      )?.textContent,
    );
    if (dialogTitle) return dialogTitle.slice(0, 60);
    const aria = cleanText(cur.getAttribute("aria-label"));
    if (aria) return aria.slice(0, 60);
    const heading = cleanText(
      cur.querySelector(":scope > h1, :scope > h2, :scope > h3, :scope > h4")
        ?.textContent,
    );
    if (heading) return heading.slice(0, 60);
    if (cur.id) return `#${cur.id}`;
    cur = cur.parentElement;
  }
  return "默认区域";
}

function cleanText(raw: string | null | undefined): string {
  return (raw ?? "").replace(/\s+/gu, " ").trim();
}

export function isGatedElementPlusButton(btn: Element): boolean {
  const label = cleanText(btn.textContent);
  if (
    btn.classList.contains("el-button--danger") ||
    btn.classList.contains("is-disabled") ||
    (btn as HTMLButtonElement).disabled
  ) {
    return true;
  }
  const explicitType = (
    btn.getAttribute("type") ??
    btn.getAttribute("native-type") ??
    ""
  ).toLowerCase();
  if (
    explicitType === "submit" ||
    (Boolean(btn.closest("form")) && (btn as HTMLButtonElement).type === "submit")
  ) {
    return true;
  }
  return GATED_BUTTON_PATTERN.test(label);
}

export function inspectElementPlusDom(
  options: ElementPlusAdapterOptions = {},
): {
  tabs: Array<{ active: string | null; items: string[] }>;
  dialogs: string[];
  filters: Array<{ label: string; placeholder?: string; value?: string }>;
  tables: Array<{
    columns: string[];
    rowCount: number;
    previewRows: string[][];
    rowActions: {
      safeUi: string[];
      gated: string[];
    };
  }>;
  buttons: {
    safeUi: string[];
    gated: string[];
    authorized: string[];
  };
} {
  const root = resolveRoot(options.rootSelector, options.rootElement);
  if (!root) {
    return {
      tabs: [],
      dialogs: [],
      filters: [],
      tables: [],
      buttons: { safeUi: [], gated: [], authorized: [] },
    };
  }

  const authorizedLabels = new Set(
    (options.allowActions ?? []).map((a) => a.label.trim()).filter(Boolean),
  );

  // 1. el-tabs
  const tabGroups = [...root.querySelectorAll(".el-tabs")]
    .filter((el) => !isInsideSpotlightUi(el) && isElementVisible(el))
    .map((tabsEl) => {
      const items = [...tabsEl.querySelectorAll(".el-tabs__item")]
        .filter(isElementVisible)
        .map((item) => ({
          label: cleanText(item.textContent),
          active:
            item.classList.contains("is-active") ||
            item.getAttribute("aria-selected") === "true",
        }))
        .filter((item) => Boolean(item.label));
      return {
        active: items.find((i) => i.active)?.label ?? null,
        items: items.map((i) => i.label),
      };
    })
    .filter((g) => g.items.length > 0);

  // 2. Open el-dialog / el-drawer
  const dialogs = [
    ...root.querySelectorAll(".el-dialog, .el-drawer"),
  ]
    .filter((el) => {
      if (isInsideSpotlightUi(el) || !isElementVisible(el)) return false;
      const overlay = el.closest(".el-overlay");
      return overlay ? isElementVisible(overlay) : true;
    })
    .map((el) =>
      cleanText(
        el.querySelector(".el-dialog__title, .el-drawer__title, header")
          ?.textContent,
      ),
    )
    .filter(Boolean);

  // 3. el-form-item filters / inputs (masking passwords)
  const filters = [...root.querySelectorAll(".el-form-item")]
    .filter((el) => !isInsideSpotlightUi(el) && isElementVisible(el))
    .map((item) => {
      const label = cleanText(
        item.querySelector(".el-form-item__label")?.textContent,
      ).replace(/[:：]$/u, "");
      const input = item.querySelector(
        "input:not([type='password']):not([type='hidden']), textarea",
      ) as HTMLInputElement | HTMLTextAreaElement | null;
      if (!label && !input?.placeholder) return null;
      return {
        label: label || cleanText(input?.placeholder),
        ...(input?.placeholder ? { placeholder: cleanText(input.placeholder) } : {}),
        ...(input?.value ? { value: input.value.slice(0, 80) } : {}),
      };
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x?.label))
    .slice(0, 30);

  // 4. el-table summaries
  const maxRows = Math.min(Math.max(options.maxTablePreviewRows ?? 8, 1), 25);
  const tables = [...root.querySelectorAll(".el-table")]
    .filter((el) => !isInsideSpotlightUi(el) && isElementVisible(el))
    .map((tableEl) => {
      const columns = [
        ...tableEl.querySelectorAll(".el-table__header-wrapper th, thead th"),
      ]
        .map((th) => cleanText(th.textContent))
        .filter(Boolean);
      const bodyRows = [
        ...tableEl.querySelectorAll(
          ".el-table__body-wrapper tbody tr, tbody tr.el-table__row",
        ),
      ].filter(isElementVisible);
      const previewRows = bodyRows.slice(0, maxRows).map((tr) =>
        [...tr.querySelectorAll("td")].map((td) =>
          cleanText(td.textContent).slice(0, 120),
        ),
      );
      const rowSafeActions = new Set<string>();
      const rowGatedActions = new Set<string>();
      for (const tr of bodyRows.slice(0, maxRows)) {
        for (const btn of tr.querySelectorAll(".el-button, .el-link")) {
          if (!isElementVisible(btn)) continue;
          const lbl = cleanText(btn.textContent);
          if (!lbl) continue;
          if (!authorizedLabels.has(lbl) && isGatedElementPlusButton(btn)) {
            rowGatedActions.add(lbl);
          } else {
            rowSafeActions.add(lbl);
          }
        }
      }
      return {
        columns,
        rowCount: bodyRows.length,
        previewRows,
        rowActions: {
          safeUi: [...rowSafeActions],
          gated: [...rowGatedActions],
        },
      };
    });

  // 5. el-button classification
  const safeUi = new Set<string>();
  const gated = new Set<string>();
  const authorized = new Set<string>();

  for (const btn of root.querySelectorAll(".el-button")) {
    if (isInsideSpotlightUi(btn) || !isElementVisible(btn)) continue;
    const label = cleanText(btn.textContent);
    if (!label) continue;
    if (authorizedLabels.has(label)) {
      authorized.add(label);
    } else if (isGatedElementPlusButton(btn)) {
      gated.add(label);
    } else {
      safeUi.add(label);
    }
  }

  return {
    tabs: tabGroups,
    dialogs,
    filters,
    tables,
    buttons: {
      safeUi: [...safeUi],
      gated: [...gated],
      authorized: [...authorized],
    },
  };
}

/**
 * Zero-business-diff Element Plus semantic UI adapter (`L1`).
 *
 * Automatically exposes safe read/UI-navigation capabilities on active Element Plus
 * pages (`el-tabs` switching, `el-dialog` / `el-drawer` closing, `el-table` data
 * inspection, and non-password filter filling) while strictly enforcing default-deny
 * on unapproved mutations (`el-button--danger`, delete/submit/pay buttons).
 */
export function elementPlusAdapter(
  options: ElementPlusAdapterOptions = {},
): SpotlightRuntimeAdapter {
  return {
    name: "element-plus",
    setup({ app, scope }) {
      const appRootGetter = (): ParentNode | null =>
        (app as unknown as { _container?: Element | null })?._container ?? null;
      const scopedOptions: ElementPlusAdapterOptions = {
        ...options,
        rootElement: options.rootElement ?? appRootGetter,
      };
      const getScopedRoot = () =>
        resolveRoot(scopedOptions.rootSelector, scopedOptions.rootElement);
      const isElementPlusPresent = (): boolean => {
        const vueApp = app as unknown as {
          component?: (name: string) => unknown;
        } | null;
        if (
          vueApp?.component?.("ElButton") ||
          vueApp?.component?.("ElTable") ||
          vueApp?.component?.("ElTabs")
        ) {
          return true;
        }
        const root = getScopedRoot();
        return Boolean(
          root?.querySelector?.(
            ".el-table, .el-tabs, .el-dialog, .el-drawer, .el-form-item, .el-button",
          ),
        );
      };
      const presenceGuard =
        options.onlyWhenPresent === true
          ? { when: () => isElementPlusPresent() }
          : {};

      const disposeContext = scope.registerContextSlice("elementPlus", () => {
        const snap = inspectElementPlusDom(scopedOptions);
        if (
          snap.tabs.length === 0 &&
          snap.dialogs.length === 0 &&
          snap.tables.length === 0 &&
          snap.filters.length === 0
        ) {
          return undefined;
        }
        return {
          tabs: snap.tabs,
          openDialogs: snap.dialogs,
          filterFields: snap.filters.map((f) => f.label),
          tableCount: snap.tables.length,
          authorizedButtons: snap.buttons.authorized,
        };
      });

      const tools: ClientTool<any, any>[] = [
        defineTool({
          name: "ep_inspect_page",
          description:
            "读取当前页面 Element Plus 组件状态（标签页 el-tabs、弹窗 el-dialog、筛选表单项 el-form、表格 el-table 列与可见数据行，以及已授权/受限按钮清单）。",
          tier: "observe",
          sideEffect: "none",
          replayPolicy: "safe",
          riskLevel: "low",
          deferLoading: true,
          ...presenceGuard,
          schema: {
            input: {
              type: "object",
              properties: {},
              additionalProperties: false,
            },
          },
          handler: () => inspectElementPlusDom(scopedOptions),
        }),
        defineTool({
          name: "ep_switch_tab",
          description: "按标签页名称切换当前页面的 Element Plus 标签页（el-tabs）。存在同名标签页时可传入 index 消歧。",
          tier: "navigate",
          sideEffect: "ui",
          replayPolicy: "safe",
          riskLevel: "low",
          deferLoading: true,
          ...presenceGuard,
          schema: {
            input: {
              type: "object",
              properties: {
                label: {
                  type: "string",
                  description: "目标标签页标题文本",
                },
                index: {
                  type: "integer",
                  description: "可选：当页面存在多个同名标签页时，指定候选序号（从 0 开始）",
                },
              },
              required: ["label"],
              additionalProperties: false,
            },
          },
          handler: async (input: { label: string; index?: number }) => {
            const target = cleanText(input?.label);
            const root = getScopedRoot();
            if (!target || !root) {
              return { ok: false, error: "label 不能为空" };
            }
            const items = [...root.querySelectorAll(".el-tabs__item")].filter(
              (el) => !isInsideSpotlightUi(el) && isElementVisible(el),
            );
            const exactMatches = items.filter(
              (el) => cleanText(el.textContent) === target,
            );
            const matches =
              exactMatches.length > 0
                ? exactMatches
                : items.filter((el) =>
                    cleanText(el.textContent).includes(target),
                  );
            if (matches.length === 0) {
              return {
                ok: false,
                error: `未找到标签页「${target}」`,
                availableTabs: items
                  .map((el) => cleanText(el.textContent))
                  .filter(Boolean),
              };
            }
            if (matches.length > 1 && input.index === undefined) {
              return {
                ok: false,
                ambiguous: true,
                error: `找到 ${matches.length} 个匹配的标签页「${target}」，请通过 index 指定具体区域`,
                candidates: matches.map((el, idx) => ({
                  index: idx,
                  label: cleanText(el.textContent),
                  context: describeElementContext(el, root),
                })),
              };
            }
            const chosen =
              input.index !== undefined ? matches[input.index] : matches[0];
            if (!chosen || !(chosen instanceof HTMLElement)) {
              return {
                ok: false,
                error: `无效的标签页候选序号 index=${String(input.index)}`,
              };
            }
            chosen.click();
            await scope.waitForReady({ timeoutMs: 3_000 });
            return { ok: true, switchedTo: cleanText(chosen.textContent) };
          },
        }),
        defineTool({
          name: "ep_close_overlay",
          description:
            "关闭当前打开的 Element Plus 弹窗（el-dialog）或抽屉（el-drawer）。",
          tier: "navigate",
          sideEffect: "ui",
          replayPolicy: "safe",
          riskLevel: "low",
          deferLoading: true,
          ...presenceGuard,
          schema: {
            input: {
              type: "object",
              properties: {
                title: {
                  type: "string",
                  description: "可选：指定要关闭的弹窗标题",
                },
              },
              additionalProperties: false,
            },
          },
          handler: async (input: { title?: string }) => {
            const root = getScopedRoot();
            if (!root) return { ok: false, error: "页面未挂载" };
            const targetTitle = cleanText(input?.title);
            const overlays = [
              ...root.querySelectorAll(".el-dialog, .el-drawer"),
            ].filter((el) => {
              if (isInsideSpotlightUi(el) || !isElementVisible(el)) {
                return false;
              }
              const overlay = el.closest(".el-overlay");
              return overlay ? isElementVisible(overlay) : true;
            });
            const matched = targetTitle
              ? overlays.find((el) =>
                  cleanText(
                    el.querySelector(".el-dialog__title, .el-drawer__title, header")
                      ?.textContent,
                  ).includes(targetTitle),
                )
              : overlays.at(-1);
            const closeBtn = matched?.querySelector(
              ".el-dialog__headerbtn, .el-drawer__close-btn",
            );
            if (!(closeBtn instanceof HTMLElement)) {
              return { ok: false, error: "未找到可关闭的打开弹窗" };
            }
            closeBtn.click();
            await scope.waitForReady({ timeoutMs: 2_000 });
            return { ok: true };
          },
        }),
      ];

      if (options.allowFormFill !== false) {
        tools.push(
          defineTool({
            name: "ep_set_filter_field",
            description:
              "在当前页面 Element Plus 筛选/搜索输入框（非密码框）中填入筛选条件文本，不会自动提交表单。",
            tier: "navigate",
            sideEffect: "ui",
            replayPolicy: "safe",
            riskLevel: "low",
            deferLoading: true,
            ...presenceGuard,
            schema: {
              input: {
                type: "object",
                properties: {
                  field: {
                    type: "string",
                    description: "表单项标签（label）或输入框占位提示（placeholder）",
                  },
                  value: {
                    type: "string",
                    description: "要填入的筛选值",
                  },
                  index: {
                    type: "integer",
                    description: "可选：存在多个同名筛选框时指定候选序号（从 0 开始）",
                  },
                },
                required: ["field", "value"],
                additionalProperties: false,
              },
            },
            handler: (input: { field: string; value: string; index?: number }) => {
              const targetField = cleanText(input?.field);
              const nextVal = String(input?.value ?? "");
              const root = getScopedRoot();
              if (!targetField || !root) {
                return { ok: false, error: "field 不能为空" };
              }
              const matchedInputs: Array<{
                el: HTMLInputElement | HTMLTextAreaElement;
                label: string;
              }> = [];
              for (const item of root.querySelectorAll(".el-form-item")) {
                if (isInsideSpotlightUi(item) || !isElementVisible(item)) continue;
                const label = cleanText(
                  item.querySelector(".el-form-item__label")?.textContent,
                ).replace(/[:：]$/u, "");
                const candidate = item.querySelector(
                  "input:not([type='password']):not([type='hidden']), textarea",
                ) as HTMLInputElement | HTMLTextAreaElement | null;
                if (
                  candidate &&
                  !candidate.disabled &&
                  !candidate.readOnly &&
                  (label === targetField ||
                    label.includes(targetField) ||
                    cleanText(candidate.placeholder).includes(targetField))
                ) {
                  matchedInputs.push({
                    el: candidate,
                    label: label || cleanText(candidate.placeholder) || targetField,
                  });
                }
              }
              if (matchedInputs.length === 0) {
                for (const candidate of root.querySelectorAll(
                  ".el-input input:not([type='password']):not([type='hidden'])",
                )) {
                  if (
                    !isInsideSpotlightUi(candidate) &&
                    isElementVisible(candidate) &&
                    candidate instanceof HTMLInputElement &&
                    !candidate.disabled &&
                    !candidate.readOnly &&
                    cleanText(candidate.placeholder).includes(targetField)
                  ) {
                    matchedInputs.push({
                      el: candidate,
                      label: cleanText(candidate.placeholder) || targetField,
                    });
                  }
                }
              }
              if (matchedInputs.length === 0) {
                return { ok: false, error: `未找到可编辑筛选框「${targetField}」` };
              }
              if (matchedInputs.length > 1 && input.index === undefined) {
                return {
                  ok: false,
                  ambiguous: true,
                  error: `找到 ${matchedInputs.length} 个匹配的筛选框「${targetField}」，请通过 index 指定具体区域`,
                  candidates: matchedInputs.map((entry, idx) => ({
                    index: idx,
                    label: entry.label,
                    context: describeElementContext(entry.el, root),
                  })),
                };
              }
              const chosenEntry =
                input.index !== undefined
                  ? matchedInputs[input.index]
                  : matchedInputs[0];
              if (!chosenEntry) {
                return {
                  ok: false,
                  error: `无效的筛选框候选序号 index=${String(input.index)}`,
                };
              }
              const inputEl = chosenEntry.el;
              const proto =
                inputEl instanceof HTMLTextAreaElement
                  ? HTMLTextAreaElement.prototype
                  : HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
              if (setter) setter.call(inputEl, nextVal);
              else inputEl.value = nextVal;
              inputEl.dispatchEvent(new Event("input", { bubbles: true }));
              inputEl.dispatchEvent(new Event("change", { bubbles: true }));
              return { ok: true, field: targetField, value: nextVal };
            },
          }),
        );
      }

      if (options.allowSafeTableRowActions !== false) {
        const authorizedLabels = new Set(
          (options.allowActions ?? []).map((a) => cleanText(a.label)).filter(Boolean),
        );
        tools.push(
          defineTool({
            name: "ep_table_row_action",
            description:
              "按行文本匹配当前页面 Element Plus 表格（el-table）的数据行，并触发该行内的安全只读/定位按钮（如「查看详情」「定位」「预览」）；删除/修改/提交/审批等高风险操作会被默认拦截。多行匹配时可通过 rowIndex 消歧。",
            tier: "navigate",
            sideEffect: "ui",
            replayPolicy: "safe",
            riskLevel: "low",
            deferLoading: true,
            ...presenceGuard,
            schema: {
              input: {
                type: "object",
                properties: {
                  rowMatch: {
                    type: "string",
                    description: "用于匹配目标数据行的关键单元格文本（如项目名称、编号）",
                  },
                  actionLabel: {
                    type: "string",
                    description: "该行操作列中的按钮名称（如「查看详情」「定位」）",
                  },
                  rowIndex: {
                    type: "integer",
                    description: "可选：当存在多行同时匹配 rowMatch 时指定候选行序号（从 0 开始）",
                  },
                },
                required: ["rowMatch", "actionLabel"],
                additionalProperties: false,
              },
            },
            handler: async (input: {
              rowMatch: string;
              actionLabel: string;
              rowIndex?: number;
            }) => {
              const root = getScopedRoot();
              const rowQuery = cleanText(input?.rowMatch);
              const actionTarget = cleanText(input?.actionLabel);
              if (!root || !rowQuery || !actionTarget) {
                return { ok: false, error: "rowMatch 与 actionLabel 不能为空" };
              }
              const allRows = [
                ...root.querySelectorAll(
                  ".el-table .el-table__body-wrapper tbody tr, .el-table tbody tr.el-table__row",
                ),
              ].filter((tr) => !isInsideSpotlightUi(tr) && isElementVisible(tr));

              const matchedRows = allRows.filter((tr) =>
                cleanText(tr.textContent).includes(rowQuery),
              );
              if (matchedRows.length === 0) {
                return {
                  ok: false,
                  error: `未在当前表格中找到包含「${rowQuery}」的数据行`,
                };
              }
              if (matchedRows.length > 1 && input.rowIndex === undefined) {
                return {
                  ok: false,
                  ambiguous: true,
                  error: `找到 ${matchedRows.length} 行匹配「${rowQuery}」，请通过 rowIndex 指定具体行`,
                  candidates: matchedRows.map((tr, idx) => ({
                    rowIndex: idx,
                    cells: [...tr.querySelectorAll("td")]
                      .map((td) => cleanText(td.textContent).slice(0, 80))
                      .filter(Boolean),
                  })),
                };
              }
              const targetRow =
                input.rowIndex !== undefined
                  ? matchedRows[input.rowIndex]
                  : matchedRows[0];
              if (!targetRow) {
                return {
                  ok: false,
                  error: `无效的表格候选行序号 rowIndex=${String(input.rowIndex)}`,
                };
              }

              const rowButtons = [
                ...targetRow.querySelectorAll(".el-button, .el-link"),
              ].filter(
                (btn) =>
                  isElementVisible(btn) &&
                  !btn.classList.contains("is-disabled") &&
                  !(btn as HTMLButtonElement).disabled,
              );
              const exactBtn = rowButtons.find(
                (btn) => cleanText(btn.textContent) === actionTarget,
              );
              const chosenBtn =
                exactBtn ??
                rowButtons.find((btn) =>
                  cleanText(btn.textContent).includes(actionTarget),
                );
              if (!chosenBtn || !(chosenBtn instanceof HTMLElement)) {
                return {
                  ok: false,
                  error: `目标行中未找到可用操作「${actionTarget}」`,
                  availableRowActions: rowButtons
                    .map((b) => cleanText(b.textContent))
                    .filter(Boolean),
                };
              }

              const btnLabel = cleanText(chosenBtn.textContent);
              if (
                !authorizedLabels.has(btnLabel) &&
                isGatedElementPlusButton(chosenBtn)
              ) {
                return {
                  ok: false,
                  blockedGated: true,
                  error: `表格行操作「${btnLabel}」属于受保护的写入或高风险操作，默认禁止自动执行`,
                };
              }

              const rowCells = [...targetRow.querySelectorAll("td")]
                .map((td) => cleanText(td.textContent).slice(0, 80))
                .filter(Boolean);
              chosenBtn.click();
              await scope.waitForReady({ timeoutMs: 3_000 });
              return {
                ok: true,
                clickedAction: btnLabel,
                rowCells,
              };
            },
          }),
        );
      }

      for (const [idx, action] of (options.allowActions ?? []).entries()) {
        const targetLabel = cleanText(action.label);
        if (!targetLabel) continue;
        const confirm = action.confirm === true;
        const safeSlug =
          targetLabel
            .normalize("NFKC")
            .replace(/[^a-zA-Z0-9_]+/gu, "_")
            .replace(/^_+|_+$/gu, "") || `btn_${idx + 1}`;
        tools.push(
          defineTool({
            name: `ep_action_${safeSlug}_${idx + 1}`,
            description:
              action.description?.trim() ||
              `点击当前页面已授权的「${targetLabel}」按钮`,
            tier: confirm ? "mutate" : "navigate",
            sideEffect: confirm ? "external" : "ui",
            replayPolicy: confirm ? "never" : "safe",
            riskLevel: confirm ? "high" : "low",
            requiresConfirmation: confirm,
            deferLoading: true,
            ...presenceGuard,
            schema: {
              input: {
                type: "object",
                properties: {
                  index: {
                    type: "integer",
                    description: "可选：存在多个同名按钮时指定候选序号（从 0 开始）",
                  },
                },
                additionalProperties: false,
              },
            },
            handler: async (input: { index?: number }) => {
              const root = getScopedRoot();
              if (!root) return { ok: false, error: "页面未挂载" };
              const matches = [...root.querySelectorAll(".el-button")].filter(
                (el) =>
                  !isInsideSpotlightUi(el) &&
                  isElementVisible(el) &&
                  cleanText(el.textContent) === targetLabel &&
                  !el.classList.contains("is-disabled") &&
                  !(el as HTMLButtonElement).disabled,
              );
              if (matches.length === 0) {
                return {
                  ok: false,
                  error: `当前页面未找到可用的「${targetLabel}」按钮`,
                };
              }
              if (matches.length > 1 && input?.index === undefined) {
                return {
                  ok: false,
                  ambiguous: true,
                  error: `找到 ${matches.length} 个同名「${targetLabel}」按钮，请通过 index 指定具体区域`,
                  candidates: matches.map((el, idx) => ({
                    index: idx,
                    label: targetLabel,
                    context: describeElementContext(el, root),
                  })),
                };
              }
              const matched =
                input?.index !== undefined ? matches[input.index] : matches[0];
              if (!matched || !(matched instanceof HTMLElement)) {
                return {
                  ok: false,
                  error: `无效的按钮候选序号 index=${String(input?.index)}`,
                };
              }
              matched.click();
              await scope.waitForReady({ timeoutMs: 3_000 });
              return { ok: true, clicked: targetLabel };
            },
          }),
        );
      }

      const disposeTools = scope.registerTools(tools);
      return () => {
        disposeContext();
        disposeTools();
      };
    },
  };
}
