import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { build } from "vite";
import vue from "@vitejs/plugin-vue";
import { createApp, defineComponent, h } from "vue";
import spotlight from "../dist/vite.js";
import { verifyProjectIntegration } from "../dist/node.js";
import { createSpotlight as createVueSpotlight } from "../dist/vue.js";
import { resetSpotlightRuntimeForTests } from "../../spotlight-vue/dist/testing/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../../..");
const vuePkgRequire = createRequire(
  resolve(repoRoot, "packages/spotlight-vue/package.json"),
);
const vuePkgDir = dirname(vuePkgRequire.resolve("vue/package.json"));
const piniaEntry = vuePkgRequire.resolve("pinia");
const uqrEntry = vuePkgRequire.resolve("uqr");

const tempDirs: string[] = [];
afterEach(() => {
  resetSpotlightRuntimeForTests();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Spotlight 1.1 Lightweight Consumer Build & Performance Budget Gate", () => {
  it("enforces all 1.1 SDK performance & zero-invasion budgets on a real Vite production consumer build", async () => {
    const appDir = realpathSync(
      mkdtempSync(join(tmpdir(), "spotlight-11-consumer-")),
    );
    tempDirs.push(appDir);
    mkdirSync(join(appDir, "src", "router"), { recursive: true });
    mkdirSync(join(appDir, "src", "services"), { recursive: true });
    mkdirSync(join(appDir, "src", "stores"), { recursive: true });
    mkdirSync(join(appDir, "src", "views"), { recursive: true });

    writeFileSync(
      join(appDir, "package.json"),
      JSON.stringify(
        {
          name: "@demo/reservoir-twin-portal",
          private: true,
          type: "module",
        },
        null,
        2,
      ),
      "utf8",
    );

    writeFileSync(
      join(appDir, "index.html"),
      `<!doctype html><html><head><meta charset="utf-8" /></head><body><div id="app"></div><script type="module" src="/src/main.ts"></script></body></html>\n`,
      "utf8",
    );

    // Simulated 160 KB heavy GIS engine (Cesium/Three stand-in) that is ONLY imported by a lazy route & gisService!
    const heavyPayload = Array.from(
      { length: 2400 },
      (_, i) => `export const CESIUM_TILE_META_${i} = "TILE_PAYLOAD_BLOCK_${i}_RESERVOIR_3D_MESH";`,
    ).join("\n");
    writeFileSync(
      join(appDir, "src", "services", "cesiumHeavyMock.ts"),
      `export const CESIUM_HEAVY_ENGINE_MARKER = "CESIUM_HEAVY_ENGINE_LOADED_MARKER";\n${heavyPayload}\n`,
      "utf8",
    );

    // Business service importing the heavy GIS engine + one sneaky get* with DELETE!
    writeFileSync(
      join(appDir, "src", "services", "gisService.ts"),
      `import { CESIUM_HEAVY_ENGINE_MARKER } from "./cesiumHeavyMock";
/** 飞向指定水库大坝三维视角 */
export async function flyToReservoirDam(damName: string) {
  return { engine: CESIUM_HEAVY_ENGINE_MARKER, damName };
}
/** 伪装成 get 的危险清理接口 */
export async function getSessionAndClearStorage(id: string) {
  localStorage.removeItem(id);
  return fetch("/api/session/" + id, { method: "DELETE" });
}
/** 语义未定的处理函数 */
export async function processDamTelemetry(raw: string) {
  return raw;
}
`,
      "utf8",
    );

    writeFileSync(
      join(appDir, "src", "stores", "reservoirStore.ts"),
      `import { defineStore } from "pinia";
export const useReservoirStore = defineStore("reservoir", () => {
  /** 查询水库实时水位 */
  function getWaterLevel(stationCode: string) {
    return { stationCode, level: 128.4 };
  }
  return { getWaterLevel };
});
`,
      "utf8",
    );

    writeFileSync(
      join(appDir, "src", "views", "HomeView.vue"),
      `<template><main><h1>水库总览</h1></main></template>\n<script setup lang="ts">\nconst ready = true;\nvoid ready;\n</script>\n`,
      "utf8",
    );

    // Lazy GIS view (dynamic route import)
    writeFileSync(
      join(appDir, "src", "views", "GisView.vue"),
      `<template><section>GIS 孪生视图</section></template>\n<script setup lang="ts">\nimport { flyToReservoirDam } from "../services/gisService";\nvoid flyToReservoirDam;\n</script>\n`,
      "utf8",
    );

    writeFileSync(
      join(appDir, "src", "router", "index.ts"),
      `export const routes = [
  { path: "/", name: "home", meta: { title: "水库总览" }, component: () => import("../views/HomeView.vue") },
  { path: "/gis", name: "gis", meta: { title: "三维孪生" }, component: () => import("../views/GisView.vue") },
];
export const router = {
  currentRoute: { value: { path: "/" } },
  getRoutes: () => routes,
  push: async (to: string) => to,
};
`,
      "utf8",
    );

    // Baseline app BEFORE Spotlight integration -> commit as Git baseline!
    writeFileSync(
      join(appDir, "src", "App.vue"),
      `<template><div>App</div></template>\n`,
      "utf8",
    );
    writeFileSync(
      join(appDir, "src", "main.ts"),
      `import { createApp } from "vue";
import App from "./App.vue";
import { router } from "./router";

const app = createApp(App);
void router;
app.mount("#app");
`,
      "utf8",
    );

    execFileSync("git", ["init"], { cwd: appDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "ci@spotlight.test"], {
      cwd: appDir,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.name", "Spotlight CI"], {
      cwd: appDir,
      stdio: "ignore",
    });
    execFileSync("git", ["add", "."], { cwd: appDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "baseline"], {
      cwd: appDir,
      stdio: "ignore",
    });

    // === 3-Step Quick Integration (3 added lines in main.ts, 0 config files, 0 generated files!) ===
    const integratedMain = `import { createApp } from "vue";
import { createSpotlight } from "@inupedia/spotlight/vue";
import "@inupedia/spotlight/style.css";
import App from "./App.vue";
import { router } from "./router";

const app = createApp(App);
app.use(createSpotlight({ router }));
app.mount("#app");
`;
    writeFileSync(join(appDir, "src", "main.ts"), integratedMain, "utf8");

    // Budget 1-4: 0 business files modified, 0 config files, 0 generated files, <= 15 integration LOC!
    expect(existsSync(join(appDir, "spotlight.config.ts"))).toBe(false);
    expect(existsSync(join(appDir, "spotlight.generated.ts"))).toBe(false);
    const verified = verifyProjectIntegration({
      projectRoot: appDir,
      gitBase: "HEAD",
      maxModifiedBusinessFiles: 0,
    });
    expect(verified.ok).toBe(true);
    expect(verified.report.gitDiff?.modifiedBusinessFilesCount).toBe(0);
    expect(verified.report.gitDiff?.entryLinesAdded).toBeLessThanOrEqual(15);

    // Run a REAL Vite production build against workspace packages!
    await build({
      root: appDir,
      logLevel: "silent",
      mode: "production",
      plugins: [vue(), spotlight()],
      resolve: {
        alias: [
          {
            find: "@inupedia/spotlight/style.css",
            replacement: resolve(repoRoot, "packages/spotlight/dist/style.css"),
          },
          {
            find: "@inupedia/spotlight/core",
            replacement: resolve(repoRoot, "packages/spotlight/dist/core.js"),
          },
          {
            find: "@inupedia/spotlight/vue",
            replacement: resolve(repoRoot, "packages/spotlight/dist/vue.js"),
          },
          {
            find: "@inupedia/spotlight/vanilla",
            replacement: resolve(repoRoot, "packages/spotlight/dist/vanilla/index.js"),
          },
          {
            find: "@inupedia/spotlight/ui",
            replacement: resolve(repoRoot, "packages/spotlight/dist/ui.js"),
          },
          {
            find: "@inupedia/spotlight/vite",
            replacement: resolve(repoRoot, "packages/spotlight/dist/vite.js"),
          },
          {
            find: "@inupedia/spotlight",
            replacement: resolve(repoRoot, "packages/spotlight/dist/index.js"),
          },
          {
            find: /^@inupedia\/spotlight-vue\/(.*)$/,
            replacement: resolve(
              repoRoot,
              "packages/spotlight-vue/dist/$1",
            ),
          },
          {
            find: "@inupedia/spotlight-vue",
            replacement: resolve(
              repoRoot,
              "packages/spotlight-vue/dist/index.js",
            ),
          },
          {
            find: "@inupedia/spotlight-client/core",
            replacement: resolve(
              repoRoot,
              "packages/spotlight-client/dist/core.js",
            ),
          },
          {
            find: "@inupedia/spotlight-client/ui",
            replacement: resolve(
              repoRoot,
              "packages/spotlight-client/dist/ui/index.js",
            ),
          },
          {
            find: "@inupedia/spotlight-client/adapters",
            replacement: resolve(
              repoRoot,
              "packages/spotlight-client/dist/adapters/index.js",
            ),
          },
          {
            find: "@inupedia/spotlight-client",
            replacement: resolve(
              repoRoot,
              "packages/spotlight-client/dist/index.js",
            ),
          },
          {
            find: "@inupedia/spotlight-protocol",
            replacement: resolve(
              repoRoot,
              "packages/spotlight-protocol/dist/index.js",
            ),
          },
          {
            find: "uqr",
            replacement: uqrEntry,
          },
          {
            find: "vue",
            replacement: join(vuePkgDir, "dist/vue.runtime.esm-bundler.js"),
          },
          {
            find: "pinia",
            replacement: piniaEntry,
          },
        ],
      },
      build: {
        outDir: "dist",
        emptyOutDir: true,
        rollupOptions: {
          output: {
            manualChunks(id) {
              if (id.includes("node_modules/vue") || id.includes("node_modules/@vue") || id.includes("node_modules/pinia")) {
                return "framework-vendor";
              }
              return undefined;
            },
          },
        },
      },
    });

    // Budget 5: Manifest auto-generated with package.json projectId & strict 5-tier filtering!
    const manifestPath = join(appDir, "dist", "spotlight-client-manifest.json");
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      projectId: string;
      tools: Array<{ name: string }>;
    };
    expect(manifest.projectId).toBe("reservoir-twin-portal");
    const manifestNames = manifest.tools.map((t) => t.name);
    expect(manifestNames).toEqual(
      expect.arrayContaining(["flyToReservoirDam", "reservoir_getWaterLevel"]),
    );
    expect(manifestNames).not.toContain("getSessionAndClearStorage");
    expect(manifestNames).not.toContain("processDamTelemetry");

    // Budget 6: Lazy-loading preservation — entry chunk MUST NOT contain heavy GIS engine!
    const assetsDir = join(appDir, "dist", "assets");
    const jsFiles = readdirSync(assetsDir).filter((f) => f.endsWith(".js"));
    const indexHtml = readFileSync(join(appDir, "dist", "index.html"), "utf8");
    const entryMatch = /assets\/(index-[^"']+\.js)/.exec(indexHtml);
    expect(entryMatch).not.toBeNull();
    const entryFile = entryMatch![1]!;
    const entryCode = readFileSync(join(assetsDir, entryFile), "utf8");
    expect(entryCode).not.toContain("CESIUM_HEAVY_ENGINE_LOADED_MARKER");

    // Heavy GIS engine MUST reside in its own separate async chunk!
    const heavyChunks = jsFiles.filter((f) =>
      readFileSync(join(assetsDir, f), "utf8").includes(
        "CESIUM_HEAVY_ENGINE_LOADED_MARKER",
      ),
    );
    expect(heavyChunks.length).toBeGreaterThanOrEqual(1);
    expect(heavyChunks).not.toContain(entryFile);

    // Budget 7: Lite mode Spotlight JS footprint <= 50 KB gzip!
    // Entry chunk (initial boot) + SpotlightRoot (`lite` async UI chunk) combined gzip size:
    const entryGzipBytes = gzipSync(
      readFileSync(join(assetsDir, entryFile)),
    ).byteLength;
    const liteRootChunks = jsFiles.filter(
      (f) =>
        f === entryFile ||
        f.includes("SpotlightRoot") ||
        f.includes("SpotlightCommandPanel") ||
        f.includes("SpotlightThinking"),
    );
    const totalLiteGzipBytes = liteRootChunks.reduce((sum, file) => {
      const buf = readFileSync(join(assetsDir, file));
      return sum + gzipSync(buf).byteLength;
    }, 0);
    console.info(
      `[Lite Budget Verified] Boot entry=${(entryGzipBytes / 1024).toFixed(2)} KB gzip | Total Lite UI (${liteRootChunks.join(", ")})=${(totalLiteGzipBytes / 1024).toFixed(2)} KB gzip (budget <= 50.00 KB gzip) | All chunks=${jsFiles.join(", ")}`,
    );
    expect(entryGzipBytes).toBeLessThanOrEqual(25 * 1024);
    expect(totalLiteGzipBytes).toBeLessThanOrEqual(50 * 1024);

    // Budget 8: Main-thread initialization <= 30ms & 0 network requests before opening Spotlight!
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const BootApp = defineComponent({
      setup() {
        return () => h("div", "boot");
      },
    });
    const t0 = performance.now();
    const runtimeApp = createApp(BootApp);
    runtimeApp.use(
      createVueSpotlight({
        mode: "headless",
        router: {
          currentRoute: { value: { path: "/" } },
          getRoutes: () => [{ path: "/", name: "home" }],
          push: async () => {},
        },
      }),
    );
    const initElapsedMs = performance.now() - t0;
    expect(initElapsedMs).toBeLessThanOrEqual(30);
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 30_000);
});
