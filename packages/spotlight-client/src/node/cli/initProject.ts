import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import type { SpotlightDiagnosticV1 } from "@inupedia/spotlight-protocol";

export type DetectedFramework = "vue" | "react" | "vanilla";

export interface InitPatchPreview {
  file: string;
  action: "modify" | "create" | "manual";
  changed: boolean;
  reason: string;
  before?: string;
  after?: string;
}

export interface SpotlightInitOptions {
  projectRoot: string;
  apply?: boolean;
  projectId?: string;
  entryFile?: string;
  viteConfigFile?: string;
}

export interface SpotlightInitResult {
  projectRoot: string;
  projectId: string;
  remoteVerificationStatus: "unverified_offline";
  framework: DetectedFramework;
  hasVite: boolean;
  patches: InitPatchPreview[];
  diagnostics: SpotlightDiagnosticV1[];
  appliedFiles: string[];
}

function detectLineEndingAndBom(raw: string): { bom: string; eol: string; body: string } {
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = bom ? raw.slice(1) : raw;
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  return { bom, eol, body };
}

function restoreLineEndingAndBom(body: string, bom: string, eol: string): string {
  const normalized = body.replace(/\r\n/gu, "\n");
  const withEol = eol === "\r\n" ? normalized.replace(/\n/gu, "\r\n") : normalized;
  return `${bom}${withEol}`;
}

function readPackageJson(projectRoot: string): Record<string, any> | null {
  const p = join(projectRoot, "package.json");
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as Record<string, any>;
  } catch {
    return null;
  }
}

function detectFramework(pkg: Record<string, any> | null): DetectedFramework {
  const deps = {
    ...(pkg?.dependencies ?? {}),
    ...(pkg?.devDependencies ?? {}),
    ...(pkg?.peerDependencies ?? {}),
  };
  if (deps.vue) return "vue";
  if (deps.react) return "react";
  return "vanilla";
}

function inferProjectId(
  projectRoot: string,
  pkg: Record<string, any> | null,
  explicit?: string,
): string {
  if (explicit?.trim()) return explicit.trim();
  if (process.env.VITE_SPOTLIGHT_PROJECT_ID?.trim()) {
    return process.env.VITE_SPOTLIGHT_PROJECT_ID.trim();
  }
  if (typeof pkg?.name === "string" && pkg.name.trim()) {
    const clean = pkg.name
      .trim()
      .replace(/^@[^/]+\//u, "")
      .replace(/[^a-zA-Z0-9._-]+/gu, "-");
    if (clean) return clean;
  }
  return basename(projectRoot).replace(/[^a-zA-Z0-9._-]+/gu, "-") || "spotlight-app";
}

function findCandidateEntries(projectRoot: string): string[] {
  const candidates = [
    "src/main.ts",
    "src/main.tsx",
    "src/main.js",
    "src/main.jsx",
    "src/index.ts",
    "src/index.tsx",
    "src/index.js",
    "src/index.jsx",
  ];
  return candidates
    .map((rel) => join(projectRoot, rel))
    .filter((abs) => existsSync(abs));
}

function findViteConfig(projectRoot: string): string | null {
  for (const name of [
    "vite.config.ts",
    "vite.config.mts",
    "vite.config.js",
    "vite.config.mjs",
  ]) {
    const abs = join(projectRoot, name);
    if (existsSync(abs)) return abs;
  }
  return null;
}

function patchViteConfigSource(raw: string): {
  changed: boolean;
  next: string;
  manualReason?: string;
} {
  if (
    raw.includes("@inupedia/spotlight/vite") ||
    raw.includes("@inupedia/spotlight-client/vite")
  ) {
    return { changed: false, next: raw };
  }
  const { bom, eol, body } = detectLineEndingAndBom(raw);
  const pluginsMatch = /plugins\s*:\s*\[/u.exec(body);
  if (!pluginsMatch) {
    return {
      changed: false,
      next: raw,
      manualReason:
        "Could not statically locate `plugins: [...]` in vite config; add `spotlight({ discovery: \"reviewed\" })` manually.",
    };
  }

  const importLine = `import spotlight from "@inupedia/spotlight/vite";\n`;
  let updated = body;
  // Insert plugin right after `plugins: [`
  const insertPos = pluginsMatch.index + pluginsMatch[0].length;
  updated =
    updated.slice(0, insertPos) +
    `spotlight({ discovery: "reviewed" }), ` +
    updated.slice(insertPos);
  updated = `${importLine}${updated}`;
  return {
    changed: true,
    next: restoreLineEndingAndBom(updated, bom, eol),
  };
}

function resolveLocalImportFile(
  fromFile: string,
  specifier: string,
  projectRoot: string,
): string | null {
  let base: string | null = null;
  if (specifier.startsWith(".") || specifier.startsWith("/")) {
    base = specifier.startsWith("/")
      ? specifier
      : resolve(fromFile, "..", specifier);
  } else if (specifier.startsWith("@/")) {
    base = resolve(projectRoot, "src", specifier.slice(2));
  }
  if (!base) return null;
  const stripped = base.replace(/\.(?:mjs|cjs|jsx|js)$/u, "");
  for (const candidate of [
    base,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.mts`,
    `${stripped}.js`,
    `${stripped}.jsx`,
    `${stripped}.mjs`,
    resolve(stripped, "index.ts"),
    resolve(stripped, "index.tsx"),
    resolve(stripped, "index.js"),
  ]) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function sourceDirectlyInstallsSpotlight(source: string): boolean {
  return (
    /\bcreateSpotlight\s*\(/u.test(source) ||
    /<\s*SpotlightProvider\b/u.test(source) ||
    /\bmountSpotlight\s*\(/u.test(source)
  );
}

function sourceAlreadyIntegratesSpotlight(
  raw: string,
  entryPath?: string,
  projectRoot?: string,
): { integrated: boolean; reason?: string } {
  if (sourceDirectlyInstallsSpotlight(raw)) {
    return { integrated: true, reason: "Application entry already integrates Spotlight" };
  }
  // Follow local helper imports (e.g. `import { createAppSpotlight } from "@/service/spotlight"`)
  // so wrapped installers are never duplicated.
  if (entryPath && projectRoot) {
    const importRegex = /import\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gu;
    let match: RegExpExecArray | null;
    while ((match = importRegex.exec(raw)) !== null) {
      const whole = match[0] ?? "";
      if (/^import\s+type\b/u.test(whole)) continue;
      const spec = match[1];
      if (!spec || (!spec.startsWith(".") && !spec.startsWith("/") && !spec.startsWith("@/"))) {
        continue;
      }
      const target = resolveLocalImportFile(entryPath, spec, projectRoot);
      if (!target) continue;
      try {
        const targetSource = readFileSync(target, "utf8");
        if (
          targetSource.includes("@inupedia/spotlight") &&
          sourceDirectlyInstallsSpotlight(targetSource)
        ) {
          return {
            integrated: true,
            reason: `Application entry already integrates Spotlight via wrapper module (${relative(projectRoot, target)})`,
          };
        }
      } catch {
        // ignore unreadable imported helper
      }
    }
  }
  return { integrated: false };
}

function patchEntrySource(
  raw: string,
  framework: DetectedFramework,
  projectId: string,
  entryPath?: string,
  projectRoot?: string,
): { changed: boolean; next: string; manualReason?: string; alreadyIntegratedReason?: string } {
  const existing = sourceAlreadyIntegratesSpotlight(raw, entryPath, projectRoot);
  if (existing.integrated) {
    return {
      changed: false,
      next: raw,
      alreadyIntegratedReason: existing.reason,
    };
  }
  const { bom, eol, body } = detectLineEndingAndBom(raw);

  if (framework === "vue") {
    const mountMatch = /(\b[a-zA-Z_$][a-zA-Z0-9_$]*)\.mount\s*\(/u.exec(body);
    if (!mountMatch) {
      return {
        changed: false,
        next: raw,
        manualReason:
          "Could not statically locate `app.mount(...)` in Vue entry; call `app.use(createSpotlight({ activation: \"on-demand\" }))` before mount.",
      };
    }
    const appVar = mountMatch[1]!;
    const importLine = `import { createSpotlight } from "@inupedia/spotlight/vue";\n`;
    const useLine = `${appVar}.use(createSpotlight({ activation: "on-demand" }));\n`;
    const updated =
      `${importLine}` +
      body.slice(0, mountMatch.index) +
      useLine +
      body.slice(mountMatch.index);
    return { changed: true, next: restoreLineEndingAndBom(updated, bom, eol) };
  }

  if (framework === "vanilla") {
    const importLine = `import { mountSpotlight } from "@inupedia/spotlight/vanilla";\n`;
    const mountSnippet = `\nexport const spotlight = mountSpotlight({\n  root: document.getElementById("app"),\n  projectId: ${JSON.stringify(projectId)},\n  serverUrl: "/spotlight-api",\n  activation: "on-demand",\n});\n`;
    return {
      changed: true,
      next: restoreLineEndingAndBom(`${importLine}${body}${mountSnippet}`, bom, eol),
    };
  }

  // React JSX entry: provide safe manual patch guidance unless simple `<App />` render is clear
  const appJsxMatch = /<App\s*\/>/u.exec(body);
  if (!appJsxMatch) {
    return {
      changed: false,
      next: raw,
      manualReason:
        "Wrap your root React component with `<SpotlightProvider activation=\"on-demand\">...</SpotlightProvider>` from `@inupedia/spotlight/react`.",
    };
  }
  const importLine = `import { SpotlightProvider } from "@inupedia/spotlight/react";\n`;
  const updated =
    `${importLine}` +
    body.slice(0, appJsxMatch.index) +
    `<SpotlightProvider activation="on-demand"><App /></SpotlightProvider>` +
    body.slice(appJsxMatch.index + appJsxMatch[0].length);
  return { changed: true, next: restoreLineEndingAndBom(updated, bom, eol) };
}

/**
 * Implements `spotlight init --dry-run` / `spotlight init --apply` (T14).
 * - Never writes in dry-run mode
 * - Strictly idempotent on repeated `--apply`
 * - Preserves BOM, CRLF/LF line endings, and user modifications
 * - Leaves original files untouched and reports manual candidate patches when multi-entry or ambiguous
 */
export function runSpotlightInit(
  options: SpotlightInitOptions,
): SpotlightInitResult {
  const projectRoot = resolve(options.projectRoot);
  const pkg = readPackageJson(projectRoot);
  const framework = detectFramework(pkg);
  const projectId = inferProjectId(projectRoot, pkg, options.projectId);
  const viteConfigPath = options.viteConfigFile
    ? resolve(projectRoot, options.viteConfigFile)
    : findViteConfig(projectRoot);
  const hasVite = Boolean(viteConfigPath && existsSync(viteConfigPath));

  const patches: InitPatchPreview[] = [];
  const diagnostics: SpotlightDiagnosticV1[] = [
    {
      code: "PROJECT_UNVERIFIED_OFFLINE",
      severity: "info",
      source: projectRoot,
      reason: `项目 "${projectId}" 未远端核验（本地离线模式，首次连接 Spotlight Server 时自动核对）。`,
      remedy:
        "Ensure projectId exists on your Spotlight Server or run `spotlight project validate`.",
    },
  ];
  const appliedFiles: string[] = [];

  if (viteConfigPath && existsSync(viteConfigPath)) {
    const raw = readFileSync(viteConfigPath, "utf8");
    const rel = relative(projectRoot, viteConfigPath);
    const res = patchViteConfigSource(raw);
    if (res.manualReason) {
      patches.push({
        file: rel,
        action: "manual",
        changed: false,
        reason: res.manualReason,
      });
      diagnostics.push({
        code: "INIT_MANUAL_PATCH_REQUIRED",
        severity: "warn",
        source: rel,
        reason: res.manualReason,
      });
    } else {
      patches.push({
        file: rel,
        action: "modify",
        changed: res.changed,
        reason: res.changed
          ? `Add spotlight({ discovery: "reviewed" }) Vite plugin`
          : "Vite config already integrates Spotlight plugin",
        ...(res.changed ? { before: raw, after: res.next } : {}),
      });
      if (options.apply && res.changed) {
        writeFileSync(viteConfigPath, res.next, "utf8");
        appliedFiles.push(rel);
      }
    }
  }

  const candidateEntries = options.entryFile
    ? [resolve(projectRoot, options.entryFile)].filter((p) => existsSync(p))
    : findCandidateEntries(projectRoot);

  if (candidateEntries.length === 0) {
    diagnostics.push({
      code: "INIT_ENTRY_NOT_FOUND",
      severity: "warn",
      source: projectRoot,
      reason: "No standard entry file (src/main.ts / src/index.ts) was found.",
      remedy: "Pass `--entry <path>` to target your application bootstrap file.",
    });
  } else if (candidateEntries.length > 1) {
    const relList = candidateEntries.map((p) => relative(projectRoot, p));
    diagnostics.push({
      code: "INIT_MULTI_ENTRY_AMBIGUOUS",
      severity: "warn",
      source: relList.join(", "),
      reason: `Multiple application entry files found (${relList.join(", ")}); refusing to guess.`,
      remedy: "Re-run with `--entry <file>` to choose the target entry explicitly.",
    });
    for (const rel of relList) {
      patches.push({
        file: rel,
        action: "manual",
        changed: false,
        reason: "Ambiguous multi-entry project; specify `--entry` to apply automatically.",
      });
    }
  } else {
    const entryPath = candidateEntries[0]!;
    const rel = relative(projectRoot, entryPath);
    const raw = readFileSync(entryPath, "utf8");
    const res = patchEntrySource(raw, framework, projectId, entryPath, projectRoot);
    if (res.manualReason) {
      patches.push({
        file: rel,
        action: "manual",
        changed: false,
        reason: res.manualReason,
      });
      diagnostics.push({
        code: "INIT_MANUAL_PATCH_REQUIRED",
        severity: "warn",
        source: rel,
        reason: res.manualReason,
      });
    } else {
      patches.push({
        file: rel,
        action: "modify",
        changed: res.changed,
        reason: res.changed
          ? `Install Spotlight (${framework}, activation: "on-demand") in entry`
          : (res.alreadyIntegratedReason ?? "Application entry already integrates Spotlight"),
        ...(res.changed ? { before: raw, after: res.next } : {}),
      });
      if (options.apply && res.changed) {
        writeFileSync(entryPath, res.next, "utf8");
        appliedFiles.push(rel);
      }
    }
  }

  return {
    projectRoot,
    projectId,
    remoteVerificationStatus: "unverified_offline",
    framework,
    hasVite,
    patches,
    diagnostics,
    appliedFiles,
  };
}
