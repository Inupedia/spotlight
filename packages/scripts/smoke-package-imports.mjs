#!/usr/bin/env node
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const packagesRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tempDir = mkdtempSync(join(tmpdir(), "inupedia-spotlight-smoke-"));

try {
  const scopeDir = join(tempDir, "node_modules", "@inupedia");
  mkdirSync(scopeDir, { recursive: true });

  for (const packageName of [
    "spotlight-protocol",
    "spotlight-memory",
    "spotlight-client",
    "spotlight-server",
    "spotlight-vue",
    "spotlight",
  ]) {
    symlinkSync(
      join(packagesRoot, packageName),
      join(scopeDir, packageName),
      "dir",
    );
  }

  const runnerPath = join(tempDir, "smoke.mjs");
  writeFileSync(
    runnerPath,
    `
const imports = [
  {
    id: "@inupedia/spotlight-protocol",
    assert(mod) {
      assertExport(mod, "SPOTLIGHT_CORE_TOOL_NAMES", this.id);
    },
  },
  {
    id: "@inupedia/spotlight-memory",
    assert(mod) {
      assertExport(mod, "classifyMemoryKind", this.id);
    },
  },
  {
    id: "@inupedia/spotlight-server",
    assert(mod) {
      assertExport(mod, "SpotlightDshRuntime", this.id);
      assertExport(mod, "buildServer", this.id);
      assertExport(mod, "YuxiKnowledgeProvider", this.id);
    },
  },
  {
    id: "@inupedia/spotlight",
    assert(mod) {
      assertExport(mod, "createSpotlight", this.id);
      assertExport(mod, "spotlightExpose", this.id);
      assertExport(mod, "defineSpotlightBindings", this.id);
      assertExport(mod, "elementPlusAdapter", this.id);
      assertExport(mod, "useSpotlight", this.id);
      assertExport(mod, "useSpotlightReady", this.id);
      assertExport(mod, "useSpotlightResource", this.id);
      assertExport(mod, "useSpotlightContext", this.id);
    },
  },
  {
    id: "@inupedia/spotlight/core",
    assert(mod) {
      assertExport(mod, "createSpotlightScope", this.id);
      assertExport(mod, "executeScopedSpotlightTool", this.id);
      assertExport(mod, "defineSpotlightBindings", this.id);
      assertExport(mod, "createSpotlightAppClient", this.id);
    },
  },
  {
    id: "@inupedia/spotlight/vanilla",
    assert(mod) {
      assertExport(mod, "mountSpotlight", this.id);
      assertExport(mod, "semanticHtmlAdapter", this.id);
      assertExport(mod, "antDesignAdapter", this.id);
    },
  },
  {
    id: "@inupedia/spotlight/ui",
    assert(mod) {
      assertExport(mod, "mountSpotlightUi", this.id);
      assertExport(mod, "renderSpotlightUiMarkdown", this.id);
    },
  },
  {
    id: "@inupedia/spotlight/plugins/voice",
    assert(mod) {
      assertExport(mod, "voicePlugin", this.id);
    },
  },
  {
    id: "@inupedia/spotlight/plugins/avatar",
    assert(mod) {
      assertExport(mod, "avatarPlugin", this.id);
    },
  },
  {
    id: "@inupedia/spotlight/node",
    assert(mod) {
      assertExport(mod, "scanProjectCapabilities", this.id);
      assertExport(mod, "generateProjectBindings", this.id);
      assertExport(mod, "verifyProjectIntegration", this.id);
      assertExport(mod, "generateIntegrationCostReport", this.id);
      assertExport(mod, "formatIntegrationCostReportMarkdown", this.id);
    },
  },
  {
    id: "@inupedia/spotlight/vue",
    assert(mod) {
      assertExport(mod, "createSpotlight", this.id);
      assertExport(mod, "voicePlugin", this.id);
      assertExport(mod, "avatarPlugin", this.id);
      assertExport(mod, "resolveSpotlightUiMode", this.id);
      assertExport(mod, "useSpotlight", this.id);
      assertExport(mod, "vSpotlight", this.id);
    },
  },
  {
    id: "@inupedia/spotlight/vite",
    assert(mod) {
      assertExport(mod, "spotlight", this.id);
      assertExport(mod, "spotlightVitePlugin", this.id);
      assertDefault(mod, this.id);
    },
  },
  {
    id: "@inupedia/spotlight/protocol",
    assert(mod) {
      assertExport(mod, "SPOTLIGHT_APP_PROTOCOL_V1", this.id);
    },
  },
  {
    id: "@inupedia/spotlight-client",
    assert(mod) {
      assertExport(mod, "createSpotlightHttp", this.id);
      if ("createNodeSkillScriptRunner" in mod) {
        throw new Error(\`\${this.id} leaked Node-only createNodeSkillScriptRunner\`);
      }
      for (const nodeOnlyExport of [
        "validateAgentSkillMarkdown",
        "validateScannedSkill",
      ]) {
        if (nodeOnlyExport in mod) {
          throw new Error(\`\${this.id} leaked Node-only \${nodeOnlyExport}\`);
        }
      }
    },
  },
  {
    id: "@inupedia/spotlight-client/node",
    assert(mod) {
      assertExport(mod, "createNodeSkillScriptRunner", this.id);
      assertExport(mod, "joinSkillScriptPath", this.id);
      assertExport(mod, "scanProjectSkills", this.id);
      assertExport(mod, "validateAgentSkillMarkdown", this.id);
      assertExport(mod, "validateScannedSkill", this.id);
    },
  },
  {
    id: "@inupedia/spotlight-client/vite",
    assert(mod) {
      if (typeof mod.default !== "function") {
        throw new Error(\`\${this.id} default export must be a function\`);
      }
    },
  },
  {
    id: "@inupedia/spotlight-vue",
    assert(mod) {
      assertExport(mod, "SpotlightVue", this.id);
      if ("resetSpotlightRuntimeForTests" in mod) {
        throw new Error(\`\${this.id} leaked testing reset helper\`);
      }
    },
  },
  {
    id: "@inupedia/spotlight-vue/remote",
    assert(mod) {
      assertExport(mod, "runRemoteSpotlightPipeline", this.id);
    },
  },
  {
    id: "@inupedia/spotlight-vue/markdown",
    assert(mod) {
      assertExport(mod, "formatSpotlightKnowledgeMarkdown", this.id);
    },
  },
  {
    id: "@inupedia/spotlight-vue/store",
    assert(mod) {
      assertExport(mod, "useSpotlightStore", this.id);
    },
  },
  {
    id: "@inupedia/spotlight-vue/testing",
    assert(mod) {
      assertExport(mod, "resetSpotlightRuntimeForTests", this.id);
    },
  },
  {
    id: "@inupedia/spotlight-vue/components",
    assert(mod) {
      assertExport(mod, "InspiraCardSpotlight", this.id);
    },
  },
  {
    id: "@inupedia/spotlight-vue/components/InspiraCardSpotlight",
    assert(mod) {
      assertDefault(mod, this.id);
    },
  },
  {
    id: "@inupedia/spotlight-vue/components/InspiraCardSpotlight.vue",
    assert(mod) {
      assertDefault(mod, this.id);
    },
  },
];

function assertExport(mod, name, id) {
  if (!(name in mod)) {
    throw new Error(\`\${id} is missing export \${name}\`);
  }
}

function assertDefault(mod, id) {
  if (!("default" in mod)) {
    throw new Error(\`\${id} is missing default export\`);
  }
}

for (const item of imports) {
  const mod = await import(item.id);
  item.assert(mod);
  console.log(\`[smoke-imports] \${item.id} ok\`);
}
`,
    "utf8",
  );

  const result = spawnSync(process.execPath, [runnerPath], {
    cwd: tempDir,
    stdio: "inherit",
    env: process.env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);

  const cssPath = join(
    packagesRoot,
    "spotlight-vue",
    "dist",
    "assets",
    "spotlight-vue.css",
  );
  if (!existsSync(cssPath)) {
    throw new Error(`missing style export target: ${cssPath}`);
  }
  console.log(
    "[smoke-imports] @inupedia/spotlight-vue/styles/spotlight-vue.css ok",
  );
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
