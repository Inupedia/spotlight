import type {
  SpotlightTurnEvent,
  SpotlightUserQuestionAnswerEntry,
  SpotlightUserQuestionItem,
} from "@inupedia/spotlight-protocol";

export interface SpotlightUiApprovalRequest {
  name: string;
  displayName?: string;
  input: Record<string, unknown>;
  reason?: string;
}

export interface SpotlightUiController {
  readonly isOpen: boolean;
  open(initialInput?: string): void;
  close(): void;
  setQuery(value: string): void;
  pushEvent(event: SpotlightTurnEvent): void;
  setError(message: string | null): void;
  requestApproval(request: SpotlightUiApprovalRequest): Promise<boolean>;
  requestUserQuestion(
    item: SpotlightUserQuestionItem,
  ): Promise<SpotlightUserQuestionAnswerEntry[]>;
  dispose(): void;
}

export interface MountSpotlightUiOptions {
  instanceId?: string;
  placeholder?: string;
  title?: string;
  onSubmit: (query: string, signal: AbortSignal) => Promise<void>;
  onCancel?: () => void;
  onClose?: () => void;
}

const UI_STYLES = `
:host {
  all: initial;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}
.sl-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2147483000;
  background: rgba(15, 23, 42, 0.42);
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding-top: 10vh;
}
.sl-backdrop[hidden] { display: none; }
.sl-dialog {
  width: min(640px, 92vw);
  max-height: 78vh;
  background: #ffffff;
  color: #0f172a;
  border-radius: 14px;
  box-shadow: 0 24px 64px rgba(15, 23, 42, 0.28);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid rgba(15, 23, 42, 0.08);
}
.sl-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 14px;
  border-bottom: 1px solid #e2e8f0;
}
.sl-badge {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
  color: #2563eb;
  background: #eff6ff;
  padding: 2px 7px;
  border-radius: 999px;
}
.sl-input {
  flex: 1;
  border: none;
  outline: none;
  font-size: 15px;
  color: #0f172a;
  background: transparent;
}
.sl-btn {
  border: 1px solid #cbd5e1;
  background: #f8fafc;
  color: #0f172a;
  border-radius: 8px;
  padding: 5px 10px;
  font-size: 12px;
  cursor: pointer;
}
.sl-btn-primary {
  background: #2563eb;
  border-color: #2563eb;
  color: #ffffff;
}
.sl-btn-danger {
  background: #dc2626;
  border-color: #dc2626;
  color: #ffffff;
}
.sl-body {
  padding: 12px 14px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: 13px;
  line-height: 1.55;
}
.sl-steps {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.sl-step {
  padding: 8px 10px;
  border-radius: 8px;
  background: #f8fafc;
  border: 1px solid #e2e8f0;
}
.sl-step-title {
  font-weight: 600;
  font-size: 12px;
  color: #334155;
}
.sl-answer {
  padding: 10px 12px;
  border-radius: 10px;
  background: #f8fafc;
  border: 1px solid #dbeafe;
}
.sl-answer p { margin: 0 0 6px; }
.sl-answer p:last-child { margin-bottom: 0; }
.sl-answer code {
  background: #e2e8f0;
  padding: 1px 4px;
  border-radius: 4px;
  font-size: 12px;
}
.sl-prompt-box {
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid #f59e0b;
  background: #fffbeb;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sl-prompt-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.sl-error {
  padding: 8px 10px;
  border-radius: 8px;
  background: #fef2f2;
  border: 1px solid #fecaca;
  color: #b91c1c;
}
`;

/**
 * Framework-agnostic Shadow-DOM isolated visual UI for Spotlight 1.2 (T12).
 * Works identically in Vanilla JS, React, and headless+UI setups with zero Vue/React dependency.
 */
export function mountSpotlightUi(
  options: MountSpotlightUiOptions,
): SpotlightUiController {
  if (typeof document === "undefined") {
    throw new Error("mountSpotlightUi requires a browser DOM environment.");
  }

  const host = document.createElement("div");
  host.dataset.spotlightUi = options.instanceId ?? "default";
  const shadow = host.attachShadow({ mode: "open" });

  const styleEl = document.createElement("style");
  styleEl.textContent = UI_STYLES;
  shadow.appendChild(styleEl);

  const backdrop = document.createElement("div");
  backdrop.className = "sl-backdrop";
  backdrop.hidden = true;
  backdrop.innerHTML = `
    <div class="sl-dialog" role="dialog" aria-modal="true" aria-label="${options.title ?? "Spotlight"}">
      <div class="sl-header">
        <span class="sl-badge">SPOTLIGHT</span>
        <input class="sl-input spotlight-input" type="text" placeholder="${options.placeholder ?? "输入问题或指令，回车执行..."}" />
        <button type="button" class="sl-btn sl-btn-primary sl-submit">发送</button>
        <button type="button" class="sl-btn sl-cancel" hidden>取消</button>
        <button type="button" class="sl-btn sl-close" aria-label="关闭">×</button>
      </div>
      <div class="sl-body">
        <div class="sl-steps"></div>
        <div class="sl-interactive"></div>
        <div class="sl-answer" hidden></div>
        <div class="sl-error" hidden></div>
      </div>
    </div>
  `;
  shadow.appendChild(backdrop);
  document.body.appendChild(host);

  const inputEl = backdrop.querySelector<HTMLInputElement>(".sl-input")!;
  const submitBtn = backdrop.querySelector<HTMLButtonElement>(".sl-submit")!;
  const cancelBtn = backdrop.querySelector<HTMLButtonElement>(".sl-cancel")!;
  const closeBtn = backdrop.querySelector<HTMLButtonElement>(".sl-close")!;
  const stepsEl = backdrop.querySelector<HTMLDivElement>(".sl-steps")!;
  const interactiveEl = backdrop.querySelector<HTMLDivElement>(".sl-interactive")!;
  const answerEl = backdrop.querySelector<HTMLDivElement>(".sl-answer")!;
  const errorEl = backdrop.querySelector<HTMLDivElement>(".sl-error")!;

  let isOpen = false;
  let disposed = false;
  let previouslyFocused: HTMLElement | null = null;
  let activeAbort: AbortController | null = null;
  let accumulatedAnswer = "";
  let pendingApprovalResolver: ((approved: boolean) => void) | null = null;
  let pendingQuestionResolver:
    | ((answers: SpotlightUserQuestionAnswerEntry[]) => void)
    | null = null;

  const setRunning = (running: boolean) => {
    submitBtn.disabled = running;
    cancelBtn.hidden = !running;
  };

  const renderMarkdownAnswer = async (text: string) => {
    if (!text.trim()) {
      answerEl.hidden = true;
      answerEl.innerHTML = "";
      return;
    }
    answerEl.hidden = false;
    // Lazy-load Markdown renderer only when first non-empty response arrives
    const { renderSpotlightUiMarkdown } = await import("./markdown.js");
    if (disposed) return;
    answerEl.innerHTML = renderSpotlightUiMarkdown(text);
  };

  const upsertStep = (id: string, title: string, detail: string) => {
    let row = stepsEl.querySelector<HTMLDivElement>(`[data-step-id="${id}"]`);
    if (!row) {
      row = document.createElement("div");
      row.className = "sl-step";
      row.dataset.stepId = id;
      stepsEl.appendChild(row);
    }
    row.innerHTML = "";
    const titleNode = document.createElement("div");
    titleNode.className = "sl-step-title";
    titleNode.textContent = title;
    row.appendChild(titleNode);
    if (detail) {
      const detailNode = document.createElement("div");
      detailNode.textContent = detail;
      row.appendChild(detailNode);
    }
  };

  const runQuery = async () => {
    const query = inputEl.value.trim();
    if (!query || activeAbort) return;
    errorEl.hidden = true;
    errorEl.textContent = "";
    stepsEl.innerHTML = "";
    interactiveEl.innerHTML = "";
    accumulatedAnswer = "";
    answerEl.hidden = true;
    answerEl.innerHTML = "";

    const ctrl = new AbortController();
    activeAbort = ctrl;
    setRunning(true);
    try {
      await options.onSubmit(query, ctrl.signal);
    } catch (error) {
      if (!ctrl.signal.aborted) {
        errorEl.hidden = false;
        errorEl.textContent =
          error instanceof Error ? error.message : String(error);
      }
    } finally {
      if (activeAbort === ctrl) {
        activeAbort = null;
        setRunning(false);
      }
    }
  };

  const onBackdropClick = (e: MouseEvent) => {
    if (e.target === backdrop) close();
  };
  const onKeydown = (e: KeyboardEvent) => {
    if (!isOpen) return;
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  };
  const onInputKeydown = (e: KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void runQuery();
    }
  };
  const onCancelClick = () => {
    activeAbort?.abort();
    options.onCancel?.();
    if (pendingApprovalResolver) {
      pendingApprovalResolver(false);
      pendingApprovalResolver = null;
      interactiveEl.innerHTML = "";
    }
  };

  backdrop.addEventListener("click", onBackdropClick);
  window.addEventListener("keydown", onKeydown);
  inputEl.addEventListener("keydown", onInputKeydown);
  submitBtn.addEventListener("click", () => void runQuery());
  cancelBtn.addEventListener("click", onCancelClick);
  closeBtn.addEventListener("click", () => close());

  const open = (initialInput?: string) => {
    if (disposed) return;
    if (!isOpen) {
      previouslyFocused =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      isOpen = true;
      backdrop.hidden = false;
    }
    if (typeof initialInput === "string" && initialInput.length > 0) {
      inputEl.value = initialInput;
    }
    inputEl.focus();
  };

  const close = () => {
    if (!isOpen) return;
    isOpen = false;
    backdrop.hidden = true;
    options.onClose?.();
    if (previouslyFocused && typeof previouslyFocused.focus === "function") {
      previouslyFocused.focus();
    }
    previouslyFocused = null;
  };

  return {
    get isOpen() {
      return isOpen;
    },
    open,
    close,
    setQuery(value) {
      inputEl.value = value;
    },
    pushEvent(event) {
      if (disposed) return;
      if (event.type === "turn.started") {
        upsertStep("understand", "理解问题", "正在分析指令...");
      } else if (event.type === "item.delta") {
        accumulatedAnswer += event.delta;
        void renderMarkdownAnswer(accumulatedAnswer);
      } else if (
        event.type === "item.started" ||
        event.type === "item.updated" ||
        event.type === "item.completed"
      ) {
        const item = event.item;
        if (item.type === "tool_call") {
          upsertStep(
            `tool-${item.id}`,
            `执行工具：${item.displayName || item.tool}`,
            item.status === "completed"
              ? item.summary || "已完成"
              : item.status === "failed"
                ? item.error?.message || "执行失败"
                : "执行中...",
          );
        } else if (item.type === "agent_message" && item.text) {
          accumulatedAnswer = item.text;
          void renderMarkdownAnswer(accumulatedAnswer);
        } else if (item.type === "error") {
          errorEl.hidden = false;
          errorEl.textContent = item.message;
        }
      } else if (event.type === "turn.completed") {
        if (event.finalResponse) {
          accumulatedAnswer = event.finalResponse;
          void renderMarkdownAnswer(accumulatedAnswer);
        }
      } else if (event.type === "turn.failed") {
        errorEl.hidden = false;
        errorEl.textContent = event.error.message;
      }
    },
    setError(message) {
      if (!message) {
        errorEl.hidden = true;
        errorEl.textContent = "";
      } else {
        errorEl.hidden = false;
        errorEl.textContent = message;
      }
    },
    requestApproval(request) {
      return new Promise<boolean>((resolve) => {
        if (disposed) {
          resolve(false);
          return;
        }
        pendingApprovalResolver = resolve;
        interactiveEl.innerHTML = "";
        const box = document.createElement("div");
        box.className = "sl-prompt-box";
        box.dataset.spotlightApproval = request.name;
        const title = document.createElement("strong");
        title.textContent = `需要确认操作：${request.displayName || request.name}`;
        box.appendChild(title);
        if (request.reason) {
          const reason = document.createElement("div");
          reason.textContent = request.reason;
          box.appendChild(reason);
        }
        const actions = document.createElement("div");
        actions.className = "sl-prompt-actions";
        const approveBtn = document.createElement("button");
        approveBtn.type = "button";
        approveBtn.className = "sl-btn sl-btn-primary";
        approveBtn.dataset.action = "approve";
        approveBtn.textContent = "确认执行";
        const denyBtn = document.createElement("button");
        denyBtn.type = "button";
        denyBtn.className = "sl-btn sl-btn-danger";
        denyBtn.dataset.action = "deny";
        denyBtn.textContent = "拒绝";

        const finish = (ok: boolean) => {
          pendingApprovalResolver = null;
          interactiveEl.innerHTML = "";
          resolve(ok);
        };
        approveBtn.addEventListener("click", () => finish(true));
        denyBtn.addEventListener("click", () => finish(false));
        actions.appendChild(approveBtn);
        actions.appendChild(denyBtn);
        box.appendChild(actions);
        interactiveEl.appendChild(box);
      });
    },
    requestUserQuestion(item) {
      return new Promise<SpotlightUserQuestionAnswerEntry[]>((resolve) => {
        if (disposed) {
          resolve([]);
          return;
        }
        pendingQuestionResolver = resolve;
        interactiveEl.innerHTML = "";
        const q = item.questions[0];
        if (!q) {
          resolve([]);
          return;
        }
        const box = document.createElement("div");
        box.className = "sl-prompt-box";
        box.dataset.spotlightQuestion = item.requestId;
        const title = document.createElement("strong");
        title.textContent = q.question;
        box.appendChild(title);
        const actions = document.createElement("div");
        actions.className = "sl-prompt-actions";
        for (const opt of q.options ?? []) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "sl-btn";
          btn.textContent = opt.label;
          btn.addEventListener("click", () => {
            pendingQuestionResolver = null;
            interactiveEl.innerHTML = "";
            resolve([{ id: q.id, selected: [opt.label] }]);
          });
          actions.appendChild(btn);
        }
        box.appendChild(actions);
        interactiveEl.appendChild(box);
      });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      activeAbort?.abort();
      activeAbort = null;
      if (pendingApprovalResolver) {
        pendingApprovalResolver(false);
        pendingApprovalResolver = null;
      }
      if (pendingQuestionResolver) {
        pendingQuestionResolver([]);
        pendingQuestionResolver = null;
      }
      backdrop.removeEventListener("click", onBackdropClick);
      window.removeEventListener("keydown", onKeydown);
      inputEl.removeEventListener("keydown", onInputKeydown);
      host.remove();
    },
  };
}
