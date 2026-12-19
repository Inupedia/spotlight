import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  compileProjectSkills,
  discoverVirtualAutoCatalog,
  emitPrecompiledSkillsModule,
  scanProjectCapabilities,
} from "../src/node/index.js";
import { spotlight } from "../src/vite/index.js";

function withTempDir(fn: (dir: string) => void | Promise<void>) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "spotlight-12-t07-09-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

describe("Spotlight 1.2 Discovery, Vite Virtual Modules & Skill Precompilation (T07 / T08 / T09)", () => {
  it(
    "excludes getEnv and sensitive env/secret getters across all discovery modes (T07)",
    withTempDir((dir) => {
      mkdirSync(join(dir, "src/services"), { recursive: true });
      writeFileSync(
        join(dir, "src/services/env.ts"),
        `export function readConfig() { return { mode: "prod" }; }\n`,
        "utf8",
      );
      writeFileSync(
        join(dir, "src/services/tickets.ts"),
        `export function getEnv() { return import.meta.env.VITE_API_URL; }\n` +
          `export function getAccessToken() { return localStorage.getItem("auth_token"); }\n` +
          `export function listTickets(dept: string) { return [{ id: "1", dept }]; }\n`,
        "utf8",
      );

      const autoCatalog = discoverVirtualAutoCatalog({ projectRoot: dir });
      const names = autoCatalog.entries.map((e) => e.descriptor.name);
      expect(names).toContain("listTickets");
      expect(names).not.toContain("getEnv");
      expect(names).not.toContain("getAccessToken");
      expect(names).not.toContain("readConfig");
    }),
  );

  it(
    "discovers Redux, Zustand, React Router, and OpenAPI candidates with provenance (T07)",
    withTempDir((dir) => {
      mkdirSync(join(dir, "src/store"), { recursive: true });
      mkdirSync(join(dir, "src/routes"), { recursive: true });
      writeFileSync(
        join(dir, "src/store/ticketsSlice.ts"),
        `import { createSlice } from "@reduxjs/toolkit";
        export const ticketsSlice = createSlice({
          name: "tickets",
          initialState: { selectedId: "" },
          reducers: {
            selectTicket(state, action) { state.selectedId = action.payload; },
            deleteTicket(state, action) { state.selectedId = ""; },
          },
        });`,
        "utf8",
      );
      writeFileSync(
        join(dir, "src/store/filterStore.ts"),
        `import { create } from "zustand";
        export const useFilterStore = create((set) => ({
          filterDept: (dept: string) => set({ dept }),
          submitBatch: () => ({}),
        }));`,
        "utf8",
      );
      writeFileSync(
        join(dir, "src/routes/index.tsx"),
        `import { createBrowserRouter } from "react-router-dom";
        export const router = createBrowserRouter([
          { path: "/tickets", children: [{ path: ":id" }] },
          { path: "/settings" },
        ]);`,
        "utf8",
      );
      writeFileSync(
        join(dir, "openapi.json"),
        JSON.stringify({
          paths: {
            "/api/orders": {
              get: { operationId: "listOrders", summary: "查询订单列表" },
              delete: { operationId: "deleteOrder", summary: "删除订单" },
            },
          },
        }),
        "utf8",
      );

      const scan = scanProjectCapabilities({ projectRoot: dir });
      expect(scan.routes.map((r) => r.path)).toEqual(
        expect.arrayContaining(["/tickets", "/tickets/:id", "/settings"]),
      );
      const byName = new Map(scan.candidates.map((c) => [c.name, c]));
      expect(byName.get("tickets_selectTicket")?.sideEffectSignals).toContain("redux:reducer");
      expect(byName.get("tickets_deleteTicket")?.requiresConfirmation).toBe(true);
      expect(byName.get("filterDept")?.sideEffectSignals).toContain("zustand:action");
      expect(byName.get("submitBatch")?.requiresConfirmation).toBe(true);
      expect(byName.get("listOrders")?.classification).toBe("UNCERTAIN");
      expect(byName.get("deleteOrder")?.requiresConfirmation).toBe(true);
    }),
  );

  it(
    "enforces discovery: 'reviewed', rejects conflicting options, and emits public @inupedia/spotlight/core imports (T08)",
    withTempDir((dir) => {
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: "demo-host",
          dependencies: { "@inupedia/spotlight": "^1.2.0" },
        }),
        "utf8",
      );
      mkdirSync(join(dir, "src/services"), { recursive: true });
      writeFileSync(
        join(dir, "src/services/orders.ts"),
        `export function listOrders() { return []; }\n`,
        "utf8",
      );

      expect(() =>
        spotlight({ discovery: "reviewed", autoDiscover: true }),
      ).toThrow(/conflicting options/i);

      const plugin = spotlight({ discovery: "reviewed" });
      (plugin.configResolved as (cfg: any) => void)({
        root: dir,
        command: "serve",
        mode: "development",
      });
      const code = (plugin.load as (id: string) => string)(
        "\0virtual:spotlight/catalog",
      );
      expect(code).toContain(`from "@inupedia/spotlight/core"`);
      expect(code).not.toContain(`"@inupedia/spotlight-client"`);
      // Unreviewed listOrders must NOT be auto-registered in reviewed mode!
      expect(code).not.toContain("listOrders");
    }),
  );

  it(
    "precompiles app skills without runtime YAML, excludes dev skills, and invalidates skillVersion on body edits (T09)",
    withTempDir((dir) => {
      mkdirSync(join(dir, ".spotlight/skills/ticket-triage"), { recursive: true });
      mkdirSync(join(dir, ".agents/skills/dev-assistant"), { recursive: true });
      mkdirSync(join(dir, "skills/internal-helper"), { recursive: true });

      const skillPath = join(dir, ".spotlight/skills/ticket-triage/SKILL.md");
      writeFileSync(
        skillPath,
        `---
name: ticket-triage
description: 工单分流与详情查询
allowed-tools:
  - openTicket
  - unknownTool
---
# 工单分流步骤
1. 先筛选工单列表。
`,
        "utf8",
      );
      writeFileSync(
        join(dir, ".agents/skills/dev-assistant/SKILL.md"),
        `---\nname: dev-assistant\ndescription: Developer only\n---\nNever bundle me.\n`,
        "utf8",
      );
      writeFileSync(
        join(dir, "skills/internal-helper/SKILL.md"),
        `---\nname: internal-helper\ndescription: Repo helper\n---\nNever bundle me.\n`,
        "utf8",
      );

      const c1 = compileProjectSkills({
        projectRoot: dir,
        knownToolNames: new Set(["openTicket"]),
      });
      expect(c1.skills.map((s) => s.name)).toEqual(["ticket-triage"]);
      expect(c1.diagnostics.map((d) => d.code)).toContain("SKILL_UNKNOWN_TOOL_REF");

      // Edit ONLY the Markdown body -> skillVersion MUST change!
      writeFileSync(
        skillPath,
        `---
name: ticket-triage
description: 工单分流与详情查询
allowed-tools:
  - openTicket
  - unknownTool
---
# 工单分流步骤
1. 先筛选工单列表。
2. 若重名则询问用户。
`,
        "utf8",
      );
      const c2 = compileProjectSkills({
        projectRoot: dir,
        knownToolNames: new Set(["openTicket"]),
      });
      expect(c2.skillVersion).not.toBe(c1.skillVersion);

      const em = emitPrecompiledSkillsModule(c2);
      expect(em).toContain("export const spotlightSkills =");
      expect(em).toContain("export const spotlightSkillVersion =");
      expect(em).not.toContain("yaml");
    }),
  );
});
