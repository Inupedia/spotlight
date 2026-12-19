import { defineTool, type ClientTool } from "../clientTool.js";
import type { SpotlightScope } from "../runtime/scope.js";

const GATED_ACTION_TEXT_REGEX =
  /删除|移除|清空|作废|退回|驳回|提交|保存|新建|创建|修改|编辑|付款|支付|打款|转账|审批|审核|发布|下线|重置|注销|解绑|导出|批量|delete|remove|drop|wipe|submit|save|pay|transfer|approve|reject|publish|export|batch/iu;

export interface SemanticDomAdapterOptions {
  /** Root DOM container or getter to confine DOM inspection/interaction (prevents cross-app leakage). */
  root?: HTMLElement | (() => HTMLElement | null) | null;
  /** Optional Portal/overlay selector explicitly owned by this app (e.g. `[data-app-portal="tickets"]`). */
  portalSelector?: string;
  /** Only expose adapter tools when the UI library or root DOM is actually present. */
  onlyWhenPresent?: boolean;
}

function resolveRoot(
  rootOpt?: HTMLElement | (() => HTMLElement | null) | null,
): HTMLElement | null {
  if (typeof document === "undefined") return null;
  if (typeof rootOpt === "function") return rootOpt() ?? null;
  return rootOpt ?? document.body;
}

function isElementVisible(el: Element | null): boolean {
  if (!el || !(el instanceof HTMLElement)) return false;
  if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
  const style =
    typeof window !== "undefined" && typeof window.getComputedStyle === "function"
      ? window.getComputedStyle(el)
      : null;
  if (style && (style.display === "none" || style.visibility === "hidden")) {
    return false;
  }
  return true;
}

function isElementDisabled(el: Element): boolean {
  if (el instanceof HTMLButtonElement || el instanceof HTMLInputElement || el instanceof HTMLSelectElement) {
    if (el.disabled) return true;
  }
  return (
    el.getAttribute("aria-disabled") === "true" ||
    el.classList.contains("is-disabled") ||
    el.classList.contains("ant-btn-disabled")
  );
}

/**
 * Fail-closed gate check shared across HTML, Element Plus, and Ant Design adapters (T13).
 * Never auto-clicks submit, delete, save, export, payment, or dangerous buttons.
 */
export function isGatedActionButton(el: HTMLElement): boolean {
  const explicitType = el.getAttribute("type")?.toLowerCase();
  const nativeType = el.getAttribute("native-type")?.toLowerCase();
  if (explicitType === "submit" || nativeType === "submit") {
    return true;
  }
  if (
    el.tagName === "BUTTON" &&
    !explicitType &&
    Boolean(el.closest("form"))
  ) {
    return true;
  }
  if (
    el.classList.contains("el-button--danger") ||
    el.classList.contains("ant-btn-dangerous") ||
    el.dataset.spotlightGated === "true"
  ) {
    return true;
  }
  const label = (
    el.textContent ||
    el.getAttribute("aria-label") ||
    el.getAttribute("title") ||
    ""
  ).trim();
  return GATED_ACTION_TEXT_REGEX.test(label);
}

function collectScopedContainers(
  options: SemanticDomAdapterOptions,
): HTMLElement[] {
  const root = resolveRoot(options.root);
  const containers: HTMLElement[] = [];
  if (root) containers.push(root);
  if (options.portalSelector && typeof document !== "undefined") {
    const portals = Array.from(
      document.querySelectorAll<HTMLElement>(options.portalSelector),
    );
    for (const p of portals) {
      if (!containers.includes(p)) containers.push(p);
    }
  }
  return containers;
}

function queryScopedAll<T extends Element>(
  containers: HTMLElement[],
  selector: string,
): T[] {
  const out: T[] = [];
  const seen = new Set<Element>();
  for (const container of containers) {
    for (const el of Array.from(container.querySelectorAll<T>(selector))) {
      if (!seen.has(el)) {
        seen.add(el);
        out.push(el);
      }
    }
  }
  return out;
}

export interface SemanticTableSummary {
  headers: string[];
  rows: Array<{ index: number; cells: string[] }>;
  visibleRowCount: number;
  virtualRange?: { start: number; end: number; total?: number };
}

export function inspectSemanticDom(
  options: SemanticDomAdapterOptions & { uiLibrary?: "html" | "antd" } = {},
) {
  const containers = collectScopedContainers(options);
  const isAntd = options.uiLibrary === "antd";

  const tabSelector = isAntd ? ".ant-tabs-tab, [role='tab']" : "[role='tab']";
  const tabs = queryScopedAll<HTMLElement>(containers, tabSelector)
    .filter((el) => isElementVisible(el) && !isElementDisabled(el))
    .map((el, index) => ({
      index,
      label: (el.textContent ?? "").trim(),
      active:
        el.getAttribute("aria-selected") === "true" ||
        el.classList.contains("ant-tabs-tab-active"),
    }))
    .filter((t) => Boolean(t.label));

  const tableSelector = isAntd ? ".ant-table" : "table";
  const tables: SemanticTableSummary[] = queryScopedAll<HTMLElement>(
    containers,
    tableSelector,
  )
    .filter((el) => isElementVisible(el))
    .slice(0, 5)
    .map((tableEl) => {
      const headers = Array.from(
        tableEl.querySelectorAll<HTMLElement>("thead th, [role='columnheader']"),
      )
        .map((th) => (th.textContent ?? "").trim())
        .filter(Boolean);
      const rowEls = Array.from(
        tableEl.querySelectorAll<HTMLElement>(
          isAntd ? "tbody tr.ant-table-row, tbody tr" : "tbody tr",
        ),
      ).filter((tr) => isElementVisible(tr));
      const rows = rowEls.slice(0, 50).map((tr, index) => ({
        index,
        cells: Array.from(tr.querySelectorAll<HTMLElement>("td")).map((td) =>
          (td.textContent ?? "").trim(),
        ),
      }));
      const virtualTotalAttr = tableEl.getAttribute("aria-rowcount");
      const virtualStartAttr = tableEl.dataset.virtualStart;
      const virtualEndAttr = tableEl.dataset.virtualEnd;
      const virtualRange =
        virtualStartAttr !== undefined || virtualTotalAttr !== null
          ? {
              start: Number(virtualStartAttr ?? 0),
              end: Number(virtualEndAttr ?? rows.length),
              ...(virtualTotalAttr ? { total: Number(virtualTotalAttr) } : {}),
            }
          : undefined;
      return {
        headers,
        rows,
        visibleRowCount: rowEls.length,
        ...(virtualRange ? { virtualRange } : {}),
      };
    });

  const dialogSelector = isAntd
    ? ".ant-modal, .ant-drawer, [role='dialog']"
    : "[role='dialog'], dialog[open]";
  const dialogs = queryScopedAll<HTMLElement>(containers, dialogSelector)
    .filter((el) => isElementVisible(el))
    .map((el) => ({
      title:
        (
          el.querySelector(".ant-modal-title, .ant-drawer-title, h1, h2, h3")
            ?.textContent ??
          el.getAttribute("aria-label") ??
          ""
        ).trim(),
    }));

  return { tabs, tables, dialogs };
}

function buildSemanticDomTools(
  prefix: "dom" | "antd",
  uiLibrary: "html" | "antd",
  options: SemanticDomAdapterOptions,
): ClientTool<any, any>[] {
  const isPresent = () => {
    if (options.onlyWhenPresent === false) return true;
    const containers = collectScopedContainers(options);
    if (containers.length === 0) return false;
    if (uiLibrary === "antd") {
      return (
        queryScopedAll(
          containers,
          ".ant-table, .ant-tabs, .ant-pagination, .ant-modal, .ant-btn, .ant-form",
        ).length > 0
      );
    }
    return true;
  };

  const inspectTool = defineTool({
    name: `${prefix}_inspect_page`,
    description:
      uiLibrary === "antd"
        ? "读取当前可见的 Ant Design 表格、标签页、分页与弹窗语义状态。"
        : "读取当前应用根节点下可见的语义化表格、标签页与弹窗状态。",
    namespace: prefix,
    tier: "observe",
    sideEffect: "none",
    replayPolicy: "safe",
    when: () => isPresent(),
    schema: {
      input: { type: "object", properties: {}, additionalProperties: false },
    },
    handler: () => inspectSemanticDom({ ...options, uiLibrary }),
  });

  const switchTabTool = defineTool({
    name: `${prefix}_switch_tab`,
    description: "安全切换可见的标签页；若存在重名标签页则要求先消歧，不盲目点击。",
    namespace: prefix,
    tier: "navigate",
    sideEffect: "ui",
    replayPolicy: "safe",
    when: () => isPresent(),
    schema: {
      input: {
        type: "object",
        properties: {
          label: { type: "string", minLength: 1 },
          index: { type: "integer", minimum: 0 },
        },
        required: ["label"],
        additionalProperties: false,
      },
    },
    handler: ({ label, index }: { label: string; index?: number }) => {
      const containers = collectScopedContainers(options);
      const selector =
        uiLibrary === "antd" ? ".ant-tabs-tab, [role='tab']" : "[role='tab']";
      const candidates = queryScopedAll<HTMLElement>(containers, selector).filter(
        (el) =>
          isElementVisible(el) &&
          !isElementDisabled(el) &&
          (el.textContent ?? "").trim() === label.trim(),
      );
      if (candidates.length === 0) {
        return { ok: false, code: "TAB_NOT_FOUND", label };
      }
      if (candidates.length > 1 && index === undefined) {
        return {
          ok: false,
          code: "TAB_AMBIGUOUS",
          label,
          matchCount: candidates.length,
          message: `存在 ${candidates.length} 个同名标签页“${label}”，请指定 index 消歧。`,
        };
      }
      const target = candidates[index ?? 0];
      if (!target) {
        return { ok: false, code: "TAB_INDEX_OUT_OF_RANGE", label, index };
      }
      target.click();
      return { ok: true, label, index: index ?? 0 };
    },
  });

  const tableRowActionTool = defineTool({
    name: `${prefix}_table_row_action`,
    description:
      "在可见表格中按行关键词或行号触发非写入、非危险的行内按钮；删除/提交/审批/导出等受控按钮会被拒绝。",
    namespace: prefix,
    tier: "navigate",
    sideEffect: "ui",
    replayPolicy: "safe",
    when: () => isPresent(),
    schema: {
      input: {
        type: "object",
        properties: {
          rowMatch: { type: "string" },
          rowIndex: { type: "integer", minimum: 0 },
          actionLabel: { type: "string", minLength: 1 },
        },
        required: ["actionLabel"],
        additionalProperties: false,
      },
    },
    handler: ({
      rowMatch,
      rowIndex,
      actionLabel,
    }: {
      rowMatch?: string;
      rowIndex?: number;
      actionLabel: string;
    }) => {
      const containers = collectScopedContainers(options);
      const rows = queryScopedAll<HTMLElement>(
        containers,
        uiLibrary === "antd" ? ".ant-table tbody tr" : "table tbody tr",
      ).filter((tr) => isElementVisible(tr));
      const matchedRows =
        rowIndex !== undefined
          ? rows[rowIndex]
            ? [{ row: rows[rowIndex]!, index: rowIndex }]
            : []
          : rows
              .map((row, index) => ({ row, index }))
              .filter(({ row }) =>
                rowMatch
                  ? (row.textContent ?? "").includes(rowMatch.trim())
                  : true,
              );
      if (matchedRows.length === 0) {
        return { ok: false, code: "ROW_NOT_FOUND", rowMatch, rowIndex };
      }
      if (matchedRows.length > 1) {
        return {
          ok: false,
          code: "ROW_AMBIGUOUS",
          matchCount: matchedRows.length,
          candidates: matchedRows.slice(0, 6).map(({ row, index }) => ({
            rowIndex: index,
            text: (row.textContent ?? "").replace(/\s+/gu, " ").trim().slice(0, 80),
          })),
        };
      }
      const targetRow = matchedRows[0]!.row;
      const buttons = Array.from(
        targetRow.querySelectorAll<HTMLElement>("button, a, [role='button']"),
      ).filter(
        (btn) =>
          isElementVisible(btn) &&
          !isElementDisabled(btn) &&
          (btn.textContent ?? "").trim().includes(actionLabel.trim()),
      );
      if (buttons.length === 0) {
        return { ok: false, code: "ACTION_NOT_FOUND", actionLabel };
      }
      const btn = buttons[0]!;
      if (isGatedActionButton(btn)) {
        return {
          ok: false,
          blockedGated: true,
          code: "ACTION_GATED_BLOCKED",
          message: `行内按钮“${actionLabel}”属于受控写入/高风险操作，已拦截自动点击。`,
        };
      }
      btn.click();
      return { ok: true, rowIndex: matchedRows[0]!.index, actionLabel };
    },
  });

  const filterInputTool = defineTool({
    name: `${prefix}_set_filter`,
    description: "填写允许的显式筛选输入框或下拉框（不会触发表单提交）。",
    namespace: prefix,
    tier: "navigate",
    sideEffect: "ui",
    replayPolicy: "safe",
    when: () => isPresent(),
    schema: {
      input: {
        type: "object",
        properties: {
          fieldLabel: { type: "string", minLength: 1 },
          value: { type: "string" },
        },
        required: ["fieldLabel", "value"],
        additionalProperties: false,
      },
    },
    handler: ({ fieldLabel, value }: { fieldLabel: string; value: string }) => {
      const containers = collectScopedContainers(options);
      const inputs = queryScopedAll<HTMLInputElement | HTMLSelectElement>(
        containers,
        "input:not([type='hidden']):not([type='password']):not([type='submit']), select",
      ).filter((el) => isElementVisible(el) && !isElementDisabled(el));

      const needle = fieldLabel.trim().toLowerCase();
      const matched = inputs.filter((el) => {
        const placeholder = (el.getAttribute("placeholder") ?? "").toLowerCase();
        const aria = (el.getAttribute("aria-label") ?? "").toLowerCase();
        const name = (el.getAttribute("name") ?? "").toLowerCase();
        const id = el.id;
        const labelText =
          id && typeof document !== "undefined"
            ? (
                document.querySelector(`label[for="${CSS.escape(id)}"]`)
                  ?.textContent ?? ""
              ).toLowerCase()
            : "";
        return (
          placeholder.includes(needle) ||
          aria.includes(needle) ||
          name === needle ||
          labelText.includes(needle)
        );
      });

      if (matched.length === 0) {
        return { ok: false, code: "FILTER_NOT_FOUND", fieldLabel };
      }
      if (matched.length > 1) {
        return {
          ok: false,
          code: "FILTER_AMBIGUOUS",
          fieldLabel,
          matchCount: matched.length,
        };
      }
      const target = matched[0]!;
      target.value = value;
      target.dispatchEvent(new Event("input", { bubbles: true }));
      target.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, fieldLabel, value };
    },
  });

  const paginateTool = defineTool({
    name: `${prefix}_paginate`,
    description: "在可见分页器上安全翻页（支持页码、上一页或下一页）。",
    namespace: prefix,
    tier: "navigate",
    sideEffect: "ui",
    replayPolicy: "safe",
    when: () => isPresent(),
    schema: {
      input: {
        type: "object",
        properties: {
          page: { type: "integer", minimum: 1 },
          direction: { type: "string", enum: ["prev", "next"] },
        },
        additionalProperties: false,
      },
    },
    handler: ({ page, direction }: { page?: number; direction?: "prev" | "next" }) => {
      const containers = collectScopedContainers(options);
      const pagers = queryScopedAll<HTMLElement>(
        containers,
        uiLibrary === "antd"
          ? ".ant-pagination"
          : "[aria-label*='pagination' i], .pagination, nav[aria-label*='分页']",
      ).filter((el) => isElementVisible(el));
      if (pagers.length === 0) {
        return { ok: false, code: "PAGINATION_NOT_FOUND" };
      }
      const pager = pagers[0]!;
      let target: HTMLElement | null = null;
      if (direction === "next") {
        target = pager.querySelector<HTMLElement>(
          ".ant-pagination-next:not(.ant-pagination-disabled) button, [aria-label*='Next' i], [aria-label*='下一页']",
        );
      } else if (direction === "prev") {
        target = pager.querySelector<HTMLElement>(
          ".ant-pagination-prev:not(.ant-pagination-disabled) button, [aria-label*='Prev' i], [aria-label*='上一页']",
        );
      } else if (typeof page === "number") {
        target =
          Array.from(
            pager.querySelectorAll<HTMLElement>(
              ".ant-pagination-item, button, a",
            ),
          ).find((el) => (el.textContent ?? "").trim() === String(page)) ?? null;
      }
      if (!target || isElementDisabled(target)) {
        return { ok: false, code: "PAGE_CONTROL_UNAVAILABLE", page, direction };
      }
      target.click();
      return { ok: true, page, direction };
    },
  });

  return [
    inspectTool,
    switchTabTool,
    tableRowActionTool,
    filterInputTool,
    paginateTool,
  ];
}

export interface SpotlightFrameworkNeutralAdapter {
  readonly name: string;
  setup(context: { scope: SpotlightScope }): () => void;
}

/** Semantic HTML L1 adapter usable in Vanilla JS, React, and Vue apps (T13). */
export function semanticHtmlAdapter(
  options: SemanticDomAdapterOptions = {},
): SpotlightFrameworkNeutralAdapter {
  return {
    name: "semantic-html",
    setup({ scope }) {
      const tools = buildSemanticDomTools("dom", "html", options);
      return scope.registerTools(tools);
    },
  };
}

/** Ant Design L1 semantic adapter for React + Ant Design admin apps (T13). */
export function antDesignAdapter(
  options: SemanticDomAdapterOptions = {},
): SpotlightFrameworkNeutralAdapter {
  return {
    name: "ant-design",
    setup({ scope }) {
      const tools = buildSemanticDomTools("antd", "antd", {
        onlyWhenPresent: true,
        ...options,
      });
      return scope.registerTools(tools);
    },
  };
}
