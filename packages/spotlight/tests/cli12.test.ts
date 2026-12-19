import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  generateReviewedSpotlightConfig,
  runSpotlightInit,
} from "../src/node.js";
import { runSpotlightCli } from "../src/cli.js";

function withTempDir(fn: (dir: string) => void) {
  return () => {
    const dir = mkdtempSync(join(tmpdir(), "spotlight-12-cli-"));
    try {
      fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

describe("Spotlight 1.2 CLI (T14)", () => {
  it(
    "init --dry-run writes nothing, --apply preserves BOM/CRLF and is idempotent on re-run",
    withTempDir((dir) => {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "@acme/ticket-admin", dependencies: { vue: "^3.5.0" } }),
        "utf8",
      );
      const viteBefore =
        `\uFEFFimport { defineConfig } from "vite";\r\nimport vue from "@vitejs/plugin-vue";\r\nexport default defineConfig({ plugins: [vue()] });\r\n`;
      const mainBefore =
        `\uFEFFimport { createApp } from "vue";\r\nimport App from "./App.vue";\r\nconst app = createApp(App);\r\napp.mount("#app");\r\n`;
      writeFileSync(join(dir, "vite.config.ts"), viteBefore, "utf8");
      writeFileSync(join(dir, "src/main.ts"), mainBefore, "utf8");

      // 1. Dry-run makes zero filesystem mutations
      const dry = runSpotlightInit({ projectRoot: dir, apply: false });
      expect(dry.projectId).toBe("ticket-admin");
      expect(dry.remoteVerificationStatus).toBe("unverified_offline");
      expect(dry.appliedFiles).toEqual([]);
      expect(readFileSync(join(dir, "vite.config.ts"), "utf8")).toBe(viteBefore);
      expect(readFileSync(join(dir, "src/main.ts"), "utf8")).toBe(mainBefore);

      // 2. Apply modifies both files while preserving UTF-8 BOM & CRLF
      const applied = runSpotlightInit({ projectRoot: dir, apply: true });
      expect(applied.appliedFiles.sort()).toEqual(["src/main.ts", "vite.config.ts"]);
      const viteAfter = readFileSync(join(dir, "vite.config.ts"), "utf8");
      const mainAfter = readFileSync(join(dir, "src/main.ts"), "utf8");
      expect(viteAfter.startsWith("\uFEFF")).toBe(true);
      expect(viteAfter).toContain("\r\n");
      expect(viteAfter).toContain(`spotlight({ discovery: "reviewed" })`);
      expect(mainAfter.startsWith("\uFEFF")).toBe(true);
      expect(mainAfter).toContain(`activation: "on-demand"`);

      // 3. Second apply produces ZERO changes
      const second = runSpotlightInit({ projectRoot: dir, apply: true });
      expect(second.appliedFiles).toEqual([]);
      expect(second.patches.every((p) => !p.changed)).toBe(true);
      expect(readFileSync(join(dir, "vite.config.ts"), "utf8")).toBe(viteAfter);
      expect(readFileSync(join(dir, "src/main.ts"), "utf8")).toBe(mainAfter);
    }),
  );

  it(
    "init refuses to guess on multi-entry projects and preserves original files",
    withTempDir((dir) => {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "multi" }), "utf8");
      writeFileSync(join(dir, "src/main.ts"), `console.log("a");\n`, "utf8");
      writeFileSync(join(dir, "src/index.ts"), `console.log("b");\n`, "utf8");

      const res = runSpotlightInit({ projectRoot: dir, apply: true });
      expect(res.appliedFiles).toEqual([]);
      expect(res.diagnostics.map((d) => d.code)).toContain("INIT_MULTI_ENTRY_AMBIGUOUS");
      expect(readFileSync(join(dir, "src/main.ts"), "utf8")).toBe(`console.log("a");\n`);
    }),
  );

  it(
    "generate --review updates only the managed section of spotlight.config.ts and preserves manual code",
    withTempDir((dir) => {
      mkdirSync(join(dir, "src/services"), { recursive: true });
      writeFileSync(
        join(dir, "src/services/orders.ts"),
        `export function listOrders() { return []; }\nexport function deleteOrder(id: string) { return id; }\n`,
        "utf8",
      );
      writeFileSync(
        join(dir, "spotlight.config.ts"),
        `import { defineSpotlightBindings } from "@inupedia/spotlight/core";\n// <spotlight:managed-start>\nexport const reviewedSpotlightBindings = {};\n// <spotlight:managed-end>\nexport default defineSpotlightBindings({\n  ...reviewedSpotlightBindings,\n  myManualTool: { description: "keep me", handler: () => true },\n});\n`,
        "utf8",
      );

      const res = generateReviewedSpotlightConfig({
        projectRoot: dir,
        selectedNames: ["listOrders"],
      });
      expect(res.written).toBe(true);
      const updated = readFileSync(join(dir, "spotlight.config.ts"), "utf8");
      expect(updated).toContain("listOrders");
      expect(updated).not.toContain("deleteOrder");
      expect(updated).toContain("myManualTool");
    }),
  );

  it(
    "verify --strict fails when git baseline or dist evidence is missing",
    withTempDir((dir) => {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "strict-demo" }), "utf8");
      const exitCode = runSpotlightCli(["verify", dir, "--strict"]);
      expect(exitCode).toBe(1);
    }),
  );

  it(
    "init detects wrapped installers imported via @/ alias without duplicating createSpotlight",
    withTempDir((dir) => {
      mkdirSync(join(dir, "src/service"), { recursive: true });
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "wrapped-vue", dependencies: { vue: "^3.5.0" } }),
        "utf8",
      );
      writeFileSync(
        join(dir, "vite.config.ts"),
        `import { spotlightVitePlugin } from "@inupedia/spotlight/vite";\nexport default { plugins: [spotlightVitePlugin({})] };\n`,
        "utf8",
      );
      writeFileSync(
        join(dir, "src/service/spotlight.ts"),
        `import { createSpotlight } from "@inupedia/spotlight/vue";\nexport function createAppSpotlight(opts: any) { return createSpotlight(opts); }\n`,
        "utf8",
      );
      writeFileSync(
        join(dir, "src/main.ts"),
        `import { createApp } from "vue";\nimport { createAppSpotlight } from "@/service/spotlight";\nconst app = createApp({});\napp.use(createAppSpotlight({}));\napp.mount("#app");\n`,
        "utf8",
      );

      const dry = runSpotlightInit({ projectRoot: dir, apply: false });
      expect(dry.patches.every((p) => !p.changed)).toBe(true);
      expect(
        dry.patches.find((p) => p.file === "src/main.ts")?.reason,
      ).toContain("wrapper module");
    }),
  );

  it(
    "CLI executes properly when invoked through a pnpm-style symlink",
    withTempDir((dir) => {
      const cliReal = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
      const linkPath = join(dir, "spotlight-bin");
      symlinkSync(cliReal, linkPath);
      const out = execFileSync(process.execPath, [linkPath, "init", dir, "--dry-run", "--json"], {
        encoding: "utf8",
      });
      const parsed = JSON.parse(out);
      expect(parsed.remoteVerificationStatus).toBe("unverified_offline");
      expect(parsed.framework).toBe("vanilla");
    }),
  );
});
