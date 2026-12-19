/**
 * Standalone Spotlight 1.2 Server Admin UI served at `/admin` (T19).
 * Completely independent from the frontend host SDK bundle (zero admin code in consumer bundles).
 * Covers all 5 required management tabs:
 * 1. 项目与环境  2. Agent 与知识  3. 工具与权限  4. Skill 与流程  5. 版本与审计
 */
export function renderSpotlightAdminHtml(environmentId: string): string {
  const safeEnv = environmentId.replace(/[<>&"']/gu, "");
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Spotlight 1.2 项目管理控制台 (${safeEnv})</title>
  <style>
    :root { --bg: #0f172a; --card: #1e293b; --line: #334155; --text: #f1f5f9; --muted: #94a3b8; --accent: #38bdf8; --danger: #ef4444; --ok: #22c55e; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: var(--bg); color: var(--text); display: grid; grid-template-columns: 260px 1fr; min-height: 100vh; }
    aside { border-right: 1px solid var(--line); padding: 16px; display: flex; flex-direction: column; gap: 12px; }
    main { padding: 20px; display: flex; flex-direction: column; gap: 16px; max-width: 1120px; }
    h1 { font-size: 16px; margin: 0; }
    .badge { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: rgba(56,189,248,0.16); color: var(--accent); display: inline-block; }
    .project-btn { width: 100%; text-align: left; padding: 10px; border-radius: 8px; border: 1px solid var(--line); background: var(--card); color: var(--text); cursor: pointer; }
    .project-btn.active { border-color: var(--accent); }
    .tabs { display: flex; gap: 8px; border-bottom: 1px solid var(--line); padding-bottom: 8px; flex-wrap: wrap; }
    .tab { padding: 6px 12px; border-radius: 8px; border: 1px solid var(--line); background: transparent; color: var(--muted); cursor: pointer; }
    .tab.active { background: var(--accent); color: #0f172a; border-color: var(--accent); font-weight: 600; }
    .card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 14px; display: flex; flex-direction: column; gap: 10px; }
    textarea, input { width: 100%; background: #0b1220; color: var(--text); border: 1px solid var(--line); border-radius: 6px; padding: 8px; font-family: ui-monospace, monospace; font-size: 12px; }
    .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    button.action { padding: 7px 14px; border-radius: 7px; border: 1px solid var(--line); background: #0b1220; color: var(--text); cursor: pointer; }
    button.primary { background: var(--accent); color: #0f172a; border-color: var(--accent); font-weight: 600; }
    button.danger { background: var(--danger); color: #fff; border-color: var(--danger); }
    pre { background: #0b1220; padding: 10px; border-radius: 8px; overflow: auto; font-size: 12px; margin: 0; max-height: 280px; }
    .status { font-size: 12px; color: var(--accent); }
  </style>
</head>
<body>
  <aside>
    <h1>Spotlight Admin</h1>
    <div><span class="badge">ENV: ${safeEnv}</span></div>
    <input id="adminToken" type="password" placeholder="Admin Bearer Token" />
    <button class="action primary" id="btnRefresh">加载项目列表</button>
    <div id="projectList"></div>
  </aside>
  <main>
    <div class="tabs" role="tablist">
      <button class="tab active" data-tab="projects">项目与环境</button>
      <button class="tab" data-tab="agent">Agent 与知识</button>
      <button class="tab" data-tab="tools">工具与权限</button>
      <button class="tab" data-tab="skills">Skill 与流程</button>
      <button class="tab" data-tab="revisions">版本与审计</button>
    </div>
    <div class="status" id="statusBar">就绪</div>
    <div class="card" id="panelContent">请选择左侧项目或刷新项目列表。</div>
  </main>
  <script>
    const state = { projects: [], selectedId: null, detail: null, activeTab: "projects", audit: [] };
    const headers = () => {
      const t = document.getElementById("adminToken").value.trim();
      return Object.assign({ "Content-Type": "application/json" }, t ? { Authorization: "Bearer " + t } : {});
    };
    const setStatus = (msg) => { document.getElementById("statusBar").textContent = msg; };
    async function api(path, opts = {}) {
      const res = await fetch("/admin/v1" + path, Object.assign({ headers: headers() }, opts));
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((data.error && data.error.message) || ("HTTP " + res.status));
      return data;
    }
    async function loadProjects() {
      try {
        const res = await api("/projects");
        state.projects = res.projects || [];
        renderSidebar();
        if (!state.selectedId && state.projects[0]) await selectProject(state.projects[0].projectId);
        setStatus("已加载 " + state.projects.length + " 个项目");
      } catch (e) { setStatus("加载失败: " + e.message); }
    }
    async function selectProject(id) {
      state.selectedId = id;
      state.detail = await api("/projects/" + encodeURIComponent(id));
      const auditRes = await api("/projects/" + encodeURIComponent(id) + "/audit");
      state.audit = auditRes.entries || [];
      renderSidebar();
      renderPanel();
    }
    function renderSidebar() {
      const el = document.getElementById("projectList");
      el.innerHTML = state.projects.map(p =>
        '<button class="project-btn ' + (p.projectId === state.selectedId ? 'active' : '') + '" data-pid="' + p.projectId + '">' +
        '<div><strong>' + p.displayName + '</strong></div>' +
        '<div style="font-size:11px;color:#94a3b8">' + p.projectId + ' · rev ' + p.activeRevision + (p.enabled ? '' : ' (已停用)') + '</div></button>'
      ).join("");
      el.querySelectorAll("[data-pid]").forEach(btn => btn.onclick = () => selectProject(btn.dataset.pid));
    }
    function renderPanel() {
      const el = document.getElementById("panelContent");
      const d = state.detail;
      if (!d) { el.textContent = "请选择项目"; return; }
      if (state.activeTab === "projects") {
        el.innerHTML = '<h3>项目与环境：' + d.projectId + ' (rev ' + d.activeRevision + ')</h3>' +
          '<div class="row">' +
          '<button class="action danger" id="btnDisable">紧急停用项目</button>' +
          '<button class="action primary" id="btnEnable">恢复项目</button></div>' +
          '<pre>' + JSON.stringify({ projectId: d.projectId, environmentId: d.environmentId, enabled: d.active.payload.enabled, members: d.draft.members || [] }, null, 2) + '</pre>';
        el.querySelector("#btnDisable").onclick = async () => { await api("/projects/" + d.projectId + "/disable", { method: "POST", body: JSON.stringify({ reason: "Admin UI disable" }) }); await selectProject(d.projectId); setStatus("项目已停用"); };
        el.querySelector("#btnEnable").onclick = async () => { await api("/projects/" + d.projectId + "/enable", { method: "POST", body: JSON.stringify({ reason: "Admin UI enable" }) }); await selectProject(d.projectId); setStatus("项目已恢复"); };
      } else if (state.activeTab === "agent") {
        el.innerHTML = '<h3>Agent 提示词与知识源</h3>' +
          '<textarea id="sysPrompt" rows="6">' + (d.draft.systemPrompt || "") + '</textarea>' +
          '<div class="row"><button class="action primary" id="btnSaveDraft">保存草稿</button><button class="action" id="btnPreview">预览规则命中</button></div>' +
          '<pre id="previewOut">' + JSON.stringify({ allowedModels: d.draft.allowedModels, knowledgeProviderRefs: d.draft.knowledgeProviderRefs, suggestedPrompts: d.draft.suggestedPrompts }, null, 2) + '</pre>';
        el.querySelector("#btnSaveDraft").onclick = async () => {
          await api("/projects/" + d.projectId + "/draft", { method: "POST", body: JSON.stringify({ baseRevision: d.draftRevision, patch: { systemPrompt: el.querySelector("#sysPrompt").value }, reason: "Update systemPrompt" }) });
          await selectProject(d.projectId); setStatus("草稿已保存");
        };
        el.querySelector("#btnPreview").onclick = async () => {
          const out = await api("/projects/" + d.projectId + "/preview", { method: "POST", body: JSON.stringify({}) });
          el.querySelector("#previewOut").textContent = JSON.stringify(out, null, 2);
        };
      } else if (state.activeTab === "tools") {
        el.innerHTML = '<h3>工具清单与紧急禁用</h3>' +
          '<div class="row"><input id="emgTool" placeholder="输入需紧急禁用的工具名" style="max-width:280px" /><button class="action danger" id="btnEmg">立即禁用工具</button></div>' +
          '<pre>' + JSON.stringify({ trustedTools: (d.draft.trustedManifest && d.draft.trustedManifest.tools || []).map(t => t.name), policy: d.active.payload.policy || {} }, null, 2) + '</pre>';
        el.querySelector("#btnEmg").onclick = async () => {
          const name = el.querySelector("#emgTool").value.trim();
          if (!name) return;
          await api("/projects/" + d.projectId + "/emergency-disable", { method: "POST", body: JSON.stringify({ toolName: name, reason: "Admin UI emergency disable" }) });
          await selectProject(d.projectId); setStatus("已紧急禁用工具 " + name);
        };
      } else if (state.activeTab === "skills") {
        el.innerHTML = '<h3>Skill 与有界工作流</h3>' +
          '<pre>' + JSON.stringify({ skills: d.draft.skills || [], workflows: d.draft.workflows || [] }, null, 2) + '</pre>';
      } else {
        el.innerHTML = '<h3>版本差异、发布与回滚</h3>' +
          '<div class="row"><button class="action primary" id="btnPublish">校验并发布草稿</button>' +
          '<input id="rbRev" type="number" placeholder="回滚目标版本号" style="max-width:160px" />' +
          '<button class="action danger" id="btnRollback">执行回滚</button></div>' +
          '<pre>' + JSON.stringify({ diff: d.diff, revisions: d.revisions, audit: state.audit.slice(0, 20) }, null, 2) + '</pre>';
        el.querySelector("#btnPublish").onclick = async () => {
          await api("/projects/" + d.projectId + "/publish", { method: "POST", body: JSON.stringify({ baseRevision: d.draftRevision, reason: "Admin UI publish" }) });
          await selectProject(d.projectId); setStatus("发布成功");
        };
        el.querySelector("#btnRollback").onclick = async () => {
          const targetRevision = Number(el.querySelector("#rbRev").value);
          if (!targetRevision) return;
          await api("/projects/" + d.projectId + "/rollback", { method: "POST", body: JSON.stringify({ baseRevision: d.activeRevision, targetRevision, reason: "Admin UI rollback" }) });
          await selectProject(d.projectId); setStatus("已回滚到修订 " + targetRevision);
        };
      }
    }
    document.querySelectorAll(".tab").forEach(btn => btn.onclick = () => {
      document.querySelectorAll(".tab").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      state.activeTab = btn.dataset.tab;
      renderPanel();
    });
    document.getElementById("btnRefresh").onclick = loadProjects;
  </script>
</body>
</html>`;
}
