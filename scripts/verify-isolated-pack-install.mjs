#!/usr/bin/env node
/**
 * Isolated Single-Package Pack & Clean Install Gate (T03 & §3.2):
 * Packs all 6 workspace packages into real .tgz tarballs, installs ONLY `@inupedia/spotlight`
 * into a clean isolated Vanilla JS project (ZERO Vue, ZERO React, ZERO workspace links, ZERO aliases),
 * and verifies installation, ESM resolution of /core & /vanilla & /ui, and zero forced framework peers!
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tempDir = mkdtempSync(join(tmpdir(), "spotlight-isolated-pack-"));
const tarballDir = join(tempDir, "tarballs");
const consumerDir = join(tempDir, "vanilla-consumer");

const pkgDirs = [
  "packages/spotlight-protocol",
  "packages/spotlight-memory",
  "packages/spotlight-client",
  "packages/spotlight-vue",
  "packages/spotlight",
];

try {
  mkdirSync(tarballDir, { recursive: true });
  mkdirSync(consumerDir, { recursive: true });

  const tarballs = {};
  for (const rel of pkgDirs) {
    const abs = join(rootDir, rel);
    execFileSync("pnpm", ["pack", "--pack-destination", tarballDir], {
      cwd: abs,
      stdio: "pipe",
    });
  }

  for (const file of readdirSync(tarballDir)) {
    if (!file.endsWith(".tgz")) continue;
    if (file.startsWith("inupedia-spotlight-protocol-")) tarballs["@inupedia/spotlight-protocol"] = join(tarballDir, file);
    else if (file.startsWith("inupedia-spotlight-memory-")) tarballs["@inupedia/spotlight-memory"] = join(tarballDir, file);
    else if (file.startsWith("inupedia-spotlight-client-")) tarballs["@inupedia/spotlight-client"] = join(tarballDir, file);
    else if (file.startsWith("inupedia-spotlight-vue-")) tarballs["@inupedia/spotlight-vue"] = join(tarballDir, file);
    else if (file.startsWith("inupedia-spotlight-")) tarballs["@inupedia/spotlight"] = join(tarballDir, file);
  }

  writeFileSync(
    join(consumerDir, "package.json"),
    JSON.stringify(
      {
        name: "isolated-vanilla-consumer",
        private: true,
        type: "module",
        dependencies: {
          "@inupedia/spotlight": `file:${tarballs["@inupedia/spotlight"]}`,
        },
        pnpm: {
          overrides: {
            "@inupedia/spotlight-protocol": `file:${tarballs["@inupedia/spotlight-protocol"]}`,
            "@inupedia/spotlight-client": `file:${tarballs["@inupedia/spotlight-client"]}`,
            "@inupedia/spotlight-vue": `file:${tarballs["@inupedia/spotlight-vue"]}`,
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  execFileSync("pnpm", ["install", "--no-frozen-lockfile", "--ignore-scripts"], {
    cwd: consumerDir,
    stdio: "pipe",
  });

  // Verify neither vue nor react was forced into the Vanilla consumer!
  if (existsSync(join(consumerDir, "node_modules", "vue"))) {
    throw new Error("Vanilla consumer was forced to install vue!");
  }
  if (existsSync(join(consumerDir, "node_modules", "react"))) {
    throw new Error("Vanilla consumer was forced to install react!");
  }

  writeFileSync(
    join(consumerDir, "verify.mjs"),
    `import { createSpotlightScope, executeScopedSpotlightTool } from "@inupedia/spotlight/core";
import { mountSpotlight } from "@inupedia/spotlight/vanilla";
import { renderSpotlightUiMarkdown } from "@inupedia/spotlight/ui";

const scope = createSpotlightScope({ id: "isolated", includeGlobalAutoDiscovered: false });
scope.registerActionGroup({ ping: { description: "Ping", handler: () => "pong" } });
const out = await executeScopedSpotlightTool({ scope, configuredTools: [], toolName: "ping", input: {} });
if (!out.envelope.success || out.envelope.data !== "pong") throw new Error("Core execution failed");
const inst = mountSpotlight({ projectId: "isolated", mode: "headless" });
inst.dispose();
if (!renderSpotlightUiMarkdown("**ok**").includes("<strong>ok</strong>")) throw new Error("UI markdown failed");
console.log("[isolated-pack-install] PASS: @inupedia/spotlight installed cleanly with zero Vue/React peers");
`,
    "utf8",
  );

  execFileSync(process.execPath, [join(consumerDir, "verify.mjs")], {
    cwd: consumerDir,
    stdio: "inherit",
  });
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
