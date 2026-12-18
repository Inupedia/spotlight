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
  /** Max preview rows returned from visible `<el-table>` inspection. Defaults to `8`. */
  maxTablePreviewRows?: number;
  /**
   * Explicit allowlist of `<el-button>` actions Spotlight is permitted to click.
   * By default (`[]`), NO `<el-button>` business action can be clicked automatically
   * (`未授权业务操作 = 0`), while safe UI navigation (`el-tabs`, `el-dialog` close,
   * `el-table` read inspection, filter inputs) works out of the box with zero business edits.
   */
  allowActions?: ElementPlusAuthorizedAction[];
  /** Optional root CSS selector scoping inspection (defaults to `document.body`). */
  rootSelector?: string;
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

function resolveRoot(rootSelector?: string): ParentNode | null {
  if (typeof document === "undefined") return null;
  if (rootSelector) {
    return document.querySelector(rootSelector);
  }
  return document.body;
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
  if ((btn as HTMLButtonElement).type === "submit") {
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
  }>;
  buttons: {
    safeUi: string[];
    gated: string[];
    authorized: string[];
  };
} {
  const root = resolveRoot(options.rootSelector);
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
      return {
        columns,
        rowCount: bodyRows.length,
        previewRows,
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
    setup({ scope }) {
      const disposeContext = scope.registerContextSlice("elementPlus", () => {
        const snap = inspectElementPlusDom(options);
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
          schema: {
            input: {
              type: "object",
              properties: {},
              additionalProperties: false,
            },
          },
          handler: () => inspectElementPlusDom(options),
        }),
        defineTool({
          name: "ep_switch_tab",
          description: "按标签页名称切换当前页面的 Element Plus 标签页（el-tabs）。",
          tier: "navigate",
          sideEffect: "ui",
          replayPolicy: "safe",
          riskLevel: "low",
          deferLoading: true,
          schema: {
            input: {
              type: "object",
              properties: {
                label: {
                  type: "string",
                  description: "目标标签页标题文本",
                },
              },
              required: ["label"],
              additionalProperties: false,
            },
          },
          handler: async (input: { label: string }) => {
            const target = cleanText(input?.label);
            const root = resolveRoot(options.rootSelector);
            if (!target || !root) {
              return { ok: false, error: "label 不能为空" };
            }
            const items = [...root.querySelectorAll(".el-tabs__item")].filter(
              (el) => !isInsideSpotlightUi(el) && isElementVisible(el),
            );
            const matched =
              items.find((el) => cleanText(el.textContent) === target) ??
              items.find((el) => cleanText(el.textContent).includes(target));
            if (!matched || !(matched instanceof HTMLElement)) {
              return {
                ok: false,
                error: `未找到标签页「${target}」`,
                availableTabs: items
                  .map((el) => cleanText(el.textContent))
                  .filter(Boolean),
              };
            }
            matched.click();
            await scope.waitForReady({ timeoutMs: 3_000 });
            return { ok: true, switchedTo: cleanText(matched.textContent) };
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
            const root = resolveRoot(options.rootSelector);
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
                },
                required: ["field", "value"],
                additionalProperties: false,
              },
            },
            handler: (input: { field: string; value: string }) => {
              const targetField = cleanText(input?.field);
              const nextVal = String(input?.value ?? "");
              const root = resolveRoot(options.rootSelector);
              if (!targetField || !root) {
                return { ok: false, error: "field 不能为空" };
              }
              let inputEl: HTMLInputElement | HTMLTextAreaElement | null = null;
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
                  (label === targetField ||
                    label.includes(targetField) ||
                    cleanText(candidate.placeholder).includes(targetField))
                ) {
                  inputEl = candidate;
                  break;
                }
              }
              if (!inputEl) {
                for (const candidate of root.querySelectorAll(
                  ".el-input input:not([type='password']):not([type='hidden'])",
                )) {
                  if (
                    !isInsideSpotlightUi(candidate) &&
                    isElementVisible(candidate) &&
                    candidate instanceof HTMLInputElement &&
                    cleanText(candidate.placeholder).includes(targetField)
                  ) {
                    inputEl = candidate;
                    break;
                  }
                }
              }
              if (!inputEl || inputEl.disabled || inputEl.readOnly) {
                return { ok: false, error: `未找到可编辑筛选框「${targetField}」` };
              }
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
            schema: {
              input: {
                type: "object",
                properties: {},
                additionalProperties: false,
              },
            },
            handler: async () => {
              const root = resolveRoot(options.rootSelector);
              if (!root) return { ok: false, error: "页面未挂载" };
              const buttons = [...root.querySelectorAll(".el-button")].filter(
                (el) => !isInsideSpotlightUi(el) && isElementVisible(el),
              );
              const matched = buttons.find(
                (el) => cleanText(el.textContent) === targetLabel,
              );
              if (
                !matched ||
                !(matched instanceof HTMLElement) ||
                matched.classList.contains("is-disabled") ||
                (matched as HTMLButtonElement).disabled
              ) {
                return {
                  ok: false,
                  error: `当前页面未找到可用的「${targetLabel}」按钮`,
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
