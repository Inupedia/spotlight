import { parse } from "@babel/parser";
import traverseImport from "@babel/traverse";
import * as t from "@babel/types";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import { gzipSync } from "node:zlib";

const traverseAst = ((
  traverseImport as unknown as { default?: typeof traverseImport }
).default ?? traverseImport) as typeof traverseImport;

export type CapabilityClassificationLevel = "L0" | "L1" | "L2" | "GATED" | "L3";

export interface ScannedRouteCapability {
  path: string;
  name?: string;
  title?: string;
  file: string;
}

export interface ScannedL1UiSurface {
  file: string;
  components: string[];
  safeButtons: string[];
  gatedButtons: string[];
}

export interface ScannedFunctionParam {
  name: string;
  type: string;
  required: boolean;
}

export interface ScannedCandidateAction {
  name: string;
  file: string;
  sourceKind: "store" | "service" | "composable" | "module";
  classification: "L2" | "GATED";
  recommendedTier: "context" | "navigate" | "mutate";
  requiresConfirmation: boolean;
  description?: string;
  params: ScannedFunctionParam[];
  alreadyBound: boolean;
}

export interface ScannedL3EngineModule {
  file: string;
  engines: string[];
  hasReadyGate: boolean;
}

export interface ScannedBoundTool {
  name: string;
  file: string;
  mechanism:
    | "defineSpotlightBindings"
    | "spotlightExpose"
    | "jsdoc-@spotlight"
    | "defineResourceProvider"
    | "useSpotlight"
    | "useSpotlightResource"
    | "defineTool"
    | "v-spotlight";
  tier: "context" | "navigate" | "mutate";
  requiresConfirmation: boolean;
}

export interface ScannedSpotlightFileTouch {
  file: string;
  role: "entry" | "config" | "business";
  loc: number;
  mechanisms: string[];
}

export interface ProjectCapabilityScanResult {
  projectRoot: string;
  scannedFilesCount: number;
  routes: ScannedRouteCapability[];
  l1UiSurfaces: ScannedL1UiSurface[];
  candidates: ScannedCandidateAction[];
  l3Modules: ScannedL3EngineModule[];
  boundTools: ScannedBoundTool[];
  touchedFiles: ScannedSpotlightFileTouch[];
  usesElementPlusAdapter: boolean;
  readyBarriersCount: number;
  manualToolWrappersCount: number;
  manualSkillsCount: number;
}

export interface ScanProjectCapabilitiesOptions {
  projectRoot: string;
}

export interface SpotlightIntegrationCostReport {
  projectRoot: string;
  generatedAt: string;
  metrics: {
    /** 1. Business source files importing Spotlight (excluding entry main.ts/App.vue & dedicated spotlight config files). */
    modifiedBusinessFilesCount: number;
    modifiedBusinessFiles: string[];
    /** Entry bootstrap files (e.g. src/main.ts, src/App.vue). */
    entryBootstrapFilesCount: number;
    entryBootstrapFiles: string[];
    /** 2. Dedicated Spotlight config/integration files & total LOC. */
    spotlightConfigFilesCount: number;
    spotlightConfigFiles: string[];
    spotlightIntegrationLoc: number;
    /** 3. Hand-written defineTool / defineClientTool wrappers count. */
    manualToolWrappersCount: number;
    /** 4. Hand-written .inupedia/skills SKILL.md files count. */
    manualSkillsCount: number;
    /** 5. Registered / manifest tools total & tier breakdown. */
    registeredToolsTotal: number;
    registeredToolsSource: "manifest" | "static-source";
    toolsByTier: {
      context: number;
      navigate: number;
      mutate: number;
    };
    deferredToolsCount: number;
    /** 6. High-risk / mutate tools missing requiresConfirmation: true. */
    unconfirmedMutateToolsCount: number;
    unconfirmedMutateTools: string[];
    /** 7. L0 discovered routes count. */
    l0RoutesCount: number;
    /** 8. L1 Element Plus safe UI coverage. */
    l1CoveredViewsCount: number;
    l1SafeUiWidgetsCount: number;
    usesElementPlusAdapter: boolean;
    /** 9. L2 bound vs candidate read/UI actions. */
    l2BoundToolsCount: number;
    l2UnboundCandidatesCount: number;
    /** 10. GATED high-risk candidates (default-denied unless bound with confirm: true) & L3 GIS/3D modules. */
    gatedCandidatesCount: number;
    gatedTemplateButtonsCount: number;
    l3EngineModulesCount: number;
    readyBarriersCount: number;
    /** 11. Built Spotlight bundle bytes (raw & gzip) when dist/assets exists. */
    spotlightBundleRawBytes: number | null;
    spotlightBundleGzipBytes: number | null;
    spotlightBundleFiles: string[];
  };
  scan: ProjectCapabilityScanResult;
}

const IGNORED_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".git",
  ".codegraph",
  ".nuxt",
  ".output",
  ".turbo",
  ".vite",
  "public",
  "scripts",
  "assets",
  "static",
  "vendor",
  "__tests__",
  "test",
  "tests",
  "e2e",
]);

const GATED_BUTTON_REGEX =
  /删除|移除|清空|作废|退回|驳回|提交|保存|新建|创建|修改|编辑|付款|支付|打款|转账|审批|审核|发布|下线|重置|注销|解绑|delete|remove|drop|wipe|submit|save|pay|transfer|approve|reject|publish/iu;

const MUTATE_FUNC_REGEX =
  /^(create|add|insert|update|edit|patch|save|submit|delete|remove|drop|clear|wipe|approve|reject|audit|pay|transfer|publish|unpublish|reset|cancel|bind|unbind|upload|import|assign|revoke|archive)/i;

const QUERY_FUNC_REGEX =
  /^(get|list|query|search|fetch|find|load|read|count|stat|inspect|check|filter|sort|select|focus|flyTo|zoom|switch|open|show|toggle|preview|locate|highlight|export)/i;

const L3_ENGINE_PACKAGES: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /^cesium(\/|$)/i, label: "cesium" },
  { pattern: /^mars3d(\/|$)/i, label: "mars3d" },
  { pattern: /^three(\/|$)/i, label: "three" },
  { pattern: /^mapbox-gl(\/|$)/i, label: "mapbox-gl" },
  { pattern: /^maplibre-gl(\/|$)/i, label: "maplibre-gl" },
  { pattern: /^@antv\/l7(\/|$)/i, label: "@antv/l7" },
  { pattern: /^ol(\/|$)/i, label: "openlayers" },
  { pattern: /^echarts-gl(\/|$)/i, label: "echarts-gl" },
  { pattern: /^(@babylonjs\/|babylonjs)/i, label: "babylonjs" },
  { pattern: /^(@xeokit\/|xeokit)/i, label: "xeokit" },
  { pattern: /^@deck\.gl\//i, label: "deck.gl" },
  { pattern: /^konva(\/|$)/i, label: "konva" },
];

function toPosixPath(p: string): string {
  return p.split(sep).join("/");
}

function isTestFile(relPath: string): boolean {
  return /\.(test|spec)\.[cm]?[jt]sx?$/i.test(relPath);
}

function walkProjectFiles(rootDir: string): string[] {
  const results: string[] = [];
  const hasSrcDir = existsSync(join(rootDir, "src"));

  if (hasSrcDir) {
    for (const cfgName of [
      "spotlight.config.ts",
      "spotlight.config.mts",
      "spotlight.config.js",
      "spotlight.config.mjs",
    ]) {
      const cfgPath = join(rootDir, cfgName);
      if (existsSync(cfgPath)) results.push(cfgPath);
    }
  }

  function visit(currentDir: string) {
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") && entry.name !== ".inupedia") {
        continue;
      }
      if (IGNORED_DIRS.has(entry.name)) continue;
      if (
        hasSrcDir &&
        currentDir === rootDir &&
        entry.isDirectory() &&
        entry.name !== "src" &&
        entry.name !== ".inupedia" &&
        entry.name !== "skills"
      ) {
        continue;
      }
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        // Skip nested subprojects / git submodules with their own package.json or .git
        if (
          existsSync(join(fullPath, "package.json")) ||
          existsSync(join(fullPath, ".git"))
        ) {
          continue;
        }
        visit(fullPath);
      } else if (entry.isFile()) {
        const rel = toPosixPath(relative(rootDir, fullPath));
        if (isTestFile(rel) || /\.d\.[cm]?ts$/i.test(rel)) continue;
        const ext = extname(entry.name).toLowerCase();
        if (
          ext === ".ts" ||
          ext === ".tsx" ||
          ext === ".js" ||
          ext === ".jsx" ||
          ext === ".mts" ||
          ext === ".mjs" ||
          ext === ".vue" ||
          entry.name === "SKILL.md"
        ) {
          results.push(fullPath);
        }
      }
    }
  }
  visit(rootDir);
  return [...new Set(results)].sort();
}

function countNonEmptyLoc(content: string): number {
  return content
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("//")).length;
}

function extractVueBlocks(sfc: string): {
  template: string;
  scripts: string[];
} {
  const templateMatch = /<template(?:\s[^>]*)?>([\s\S]*?)<\/template>/iu.exec(
    sfc,
  );
  const scripts: string[] = [];
  const scriptRegex = /<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/giu;
  let match: RegExpExecArray | null;
  while ((match = scriptRegex.exec(sfc)) !== null) {
    if (match[1]) scripts.push(match[1]);
  }
  return {
    template: templateMatch?.[1] ?? "",
    scripts,
  };
}

function classifySpotlightFileRole(
  relPath: string,
): "entry" | "config" | "business" {
  const norm = relPath.toLowerCase();
  if (
    /^spotlight\.config\.[cm]?[jt]s$/i.test(norm) ||
    /(^|\/)spotlight\/.*$/i.test(norm) ||
    /(^|\/)project\/agent\/.*$/i.test(norm) ||
    /(^|\/)plugins\/spotlight[^/]*\.[cm]?[jt]s$/i.test(norm) ||
    /(^|\/)spotlight\.plugin\.[cm]?[jt]s$/i.test(norm) ||
    (!/(^|\/)(views|pages|components)\//i.test(norm) &&
      /(^|\/)spotlight\.[cm]?[jt]s$/i.test(norm))
  ) {
    return "config";
  }
  if (
    /^src\/main\.[cm]?[jt]sx?$/i.test(norm) ||
    /^src\/app\.vue$/i.test(norm) ||
    /^main\.[cm]?[jt]sx?$/i.test(norm) ||
    /^app\.vue$/i.test(norm)
  ) {
    return "entry";
  }
  return "business";
}

function classifySourceModuleKind(
  relPath: string,
): ScannedCandidateAction["sourceKind"] | null {
  const norm = relPath.toLowerCase();
  if (/(^|\/)(stores?|pinia)\//i.test(norm)) return "store";
  if (/(^|\/)(api|services?|requests?)\//i.test(norm)) return "service";
  if (/(^|\/)(composables?|hooks?)\//i.test(norm)) return "composable";
  if (/(^|\/)utils?\//i.test(norm)) return null;
  return null;
}

function formatTsType(annotation?: t.TSTypeAnnotation | t.TypeAnnotation | t.Noop | null): string {
  if (!annotation || !t.isTSTypeAnnotation(annotation)) return "unknown";
  const node = annotation.typeAnnotation;
  if (t.isTSStringKeyword(node)) return "string";
  if (t.isTSNumberKeyword(node)) return "number";
  if (t.isTSBooleanKeyword(node)) return "boolean";
  if (t.isTSArrayType(node)) return "array";
  if (t.isTSTypeLiteral(node)) return "object";
  if (t.isTSUnionType(node)) {
    return node.types
      .map((item) => {
        if (t.isTSLiteralType(item) && t.isStringLiteral(item.literal)) {
          return JSON.stringify(item.literal.value);
        }
        if (t.isTSStringKeyword(item)) return "string";
        if (t.isTSNumberKeyword(item)) return "number";
        if (t.isTSBooleanKeyword(item)) return "boolean";
        return "unknown";
      })
      .join(" | ");
  }
  if (t.isTSTypeReference(node) && t.isIdentifier(node.typeName)) {
    return node.typeName.name;
  }
  return "object";
}

function extractFunctionParams(
  params: Array<t.FunctionParameter | t.TSParameterProperty>,
): ScannedFunctionParam[] {
  const out: ScannedFunctionParam[] = [];
  for (const raw of params) {
    const param = t.isTSParameterProperty(raw) ? raw.parameter : raw;
    if (t.isIdentifier(param)) {
      out.push({
        name: param.name,
        type: formatTsType(param.typeAnnotation),
        required: !param.optional,
      });
    } else if (t.isAssignmentPattern(param) && t.isIdentifier(param.left)) {
      out.push({
        name: param.left.name,
        type: formatTsType(param.left.typeAnnotation),
        required: false,
      });
    } else if (t.isObjectPattern(param)) {
      for (const prop of param.properties) {
        if (t.isObjectProperty(prop) && t.isIdentifier(prop.key)) {
          const isOptional = t.isAssignmentPattern(prop.value);
          out.push({
            name: prop.key.name,
            type: "unknown",
            required: !isOptional,
          });
        }
      }
    }
  }
  return out;
}

function extractLeadingComment(node: t.Node): string | undefined {
  const comments = node.leadingComments;
  if (!comments || comments.length === 0) return undefined;
  const last = comments[comments.length - 1];
  if (!last) return undefined;
  const cleaned = last.value
    .replace(/^\*+/gu, "")
    .split(/\r?\n/u)
    .map((line) => line.replace(/^\s*\*\s?/u, "").trim())
    .filter((line) => line.length > 0 && !line.startsWith("@"))
    .join(" ")
    .trim();
  return cleaned || undefined;
}

function bodyContainsMutatingHttpCall(fnNode: t.Function): boolean {
  let found = false;
  const code = JSON.stringify(fnNode.body);
  if (
    /"(post|put|patch|delete)"/i.test(code) &&
    /"(POST|PUT|PATCH|DELETE|post|put|patch|delete)"/.test(code)
  ) {
    found = true;
  }
  return found;
}

function getObjectPropLiteralString(
  obj: t.ObjectExpression,
  propName: string,
): string | undefined {
  for (const prop of obj.properties) {
    if (!t.isObjectProperty(prop)) continue;
    const key = t.isIdentifier(prop.key)
      ? prop.key.name
      : t.isStringLiteral(prop.key)
        ? prop.key.value
        : null;
    if (key !== propName) continue;
    if (t.isStringLiteral(prop.value)) return prop.value.value;
  }
  return undefined;
}

function getObjectPropBoolean(
  obj: t.ObjectExpression,
  propName: string,
): boolean | undefined {
  for (const prop of obj.properties) {
    if (!t.isObjectProperty(prop)) continue;
    const key = t.isIdentifier(prop.key)
      ? prop.key.name
      : t.isStringLiteral(prop.key)
        ? prop.key.value
        : null;
    if (key !== propName) continue;
    if (t.isBooleanLiteral(prop.value)) return prop.value.value;
  }
  return undefined;
}

function getObjectPropObject(
  obj: t.ObjectExpression,
  propName: string,
): t.ObjectExpression | undefined {
  for (const prop of obj.properties) {
    if (!t.isObjectProperty(prop)) continue;
    const key = t.isIdentifier(prop.key)
      ? prop.key.name
      : t.isStringLiteral(prop.key)
        ? prop.key.value
        : null;
    if (key !== propName) continue;
    if (t.isObjectExpression(prop.value)) return prop.value;
  }
  return undefined;
}

function scanVueTemplateL1(
  relPath: string,
  template: string,
): {
  surface: ScannedL1UiSurface | null;
  vSpotlightTools: ScannedBoundTool[];
} {
  const components = new Set<string>();
  const tagChecks: Array<[RegExp, string]> = [
    [/<el-tabs\b/iu, "el-tabs"],
    [/<el-table\b/iu, "el-table"],
    [/<el-dialog\b/iu, "el-dialog"],
    [/<el-drawer\b/iu, "el-drawer"],
    [/<el-form-item\b/iu, "el-form-item"],
    [/<el-select\b/iu, "el-select"],
    [/<el-input\b/iu, "el-input"],
  ];
  for (const [regex, name] of tagChecks) {
    if (regex.test(template)) components.add(name);
  }

  const safeButtons = new Set<string>();
  const gatedButtons = new Set<string>();
  const buttonRegex = /<el-button\b([^>]*)>([\s\S]*?)<\/el-button>/giu;
  let match: RegExpExecArray | null;
  while ((match = buttonRegex.exec(template)) !== null) {
    const attrs = match[1] ?? "";
    const innerText = (match[2] ?? "")
      .replace(/<[^>]+>/gu, " ")
      .replace(/\{\{[\s\S]*?\}\}/gu, "")
      .replace(/\s+/gu, " ")
      .trim();
    if (!innerText) continue;
    const isDangerAttr =
      /\btype\s*=\s*["']danger["']/iu.test(attrs) ||
      /\bnative-type\s*=\s*["']submit["']/iu.test(attrs);
    if (isDangerAttr || GATED_BUTTON_REGEX.test(innerText)) {
      gatedButtons.add(innerText);
    } else {
      safeButtons.add(innerText);
    }
  }

  const vSpotlightTools: ScannedBoundTool[] = [];
  const vSpotlightRegex = /\bv-spotlight(?::([a-zA-Z0-9_-]+))?(?:\.([a-zA-Z0-9_.-]+))?\s*=\s*["']([^"']+)["']/gu;
  let vMatch: RegExpExecArray | null;
  while ((vMatch = vSpotlightRegex.exec(template)) !== null) {
    const modifiers = vMatch[2] ?? "";
    const expr = vMatch[3] ?? "v_spotlight_action";
    const confirm = modifiers.split(".").includes("confirm");
    vSpotlightTools.push({
      name: expr.slice(0, 60),
      file: relPath,
      mechanism: "v-spotlight",
      tier: confirm ? "mutate" : "navigate",
      requiresConfirmation: confirm,
    });
  }

  const surface =
    components.size > 0 || safeButtons.size > 0 || gatedButtons.size > 0
      ? {
          file: relPath,
          components: [...components],
          safeButtons: [...safeButtons],
          gatedButtons: [...gatedButtons],
        }
      : null;

  return { surface, vSpotlightTools };
}

export function scanProjectCapabilities(
  options: ScanProjectCapabilitiesOptions,
): ProjectCapabilityScanResult {
  const projectRoot = resolve(options.projectRoot);
  const allFiles = walkProjectFiles(projectRoot);

  const routes: ScannedRouteCapability[] = [];
  const seenRoutes = new Set<string>();
  const l1UiSurfaces: ScannedL1UiSurface[] = [];
  const rawCandidates: Array<Omit<ScannedCandidateAction, "alreadyBound">> = [];
  const l3Modules: ScannedL3EngineModule[] = [];
  const boundTools: ScannedBoundTool[] = [];
  const touchedFiles: ScannedSpotlightFileTouch[] = [];
  let usesElementPlusAdapter = false;
  let readyBarriersCount = 0;
  let manualToolWrappersCount = 0;
  let manualSkillsCount = 0;

  for (const absPath of allFiles) {
    const relPath = toPosixPath(relative(projectRoot, absPath));
    if (relPath.endsWith("/SKILL.md") || relPath === "SKILL.md") {
      if (relPath.includes(".inupedia/skills/") || relPath.startsWith("skills/")) {
        manualSkillsCount += 1;
      }
      continue;
    }

    let rawContent = "";
    try {
      rawContent = readFileSync(absPath, "utf8");
    } catch {
      continue;
    }

    const isVue = relPath.endsWith(".vue");
    const mechanisms = new Set<string>();
    const scriptsToParse: string[] = [];

    if (isVue) {
      const { template, scripts } = extractVueBlocks(rawContent);
      if (template) {
        const { surface, vSpotlightTools } = scanVueTemplateL1(relPath, template);
        if (surface) l1UiSurfaces.push(surface);
        if (vSpotlightTools.length > 0) {
          mechanisms.add("v-spotlight");
          boundTools.push(...vSpotlightTools);
        }
      }
      scriptsToParse.push(...scripts);
    } else {
      scriptsToParse.push(rawContent);
    }

    const detectedEngines = new Set<string>();
    let fileHasReadyGate = false;
    let importsSpotlight = false;
    const isRouterCandidate =
      /router|routes/i.test(relPath) || rawContent.includes("createRouter");
    const candidateSourceKind = classifySourceModuleKind(relPath);

    for (const scriptCode of scriptsToParse) {
      let ast: t.File;
      try {
        ast = parse(scriptCode, {
          sourceType: "module",
          plugins: ["typescript", "jsx", "decorators-legacy"],
          errorRecovery: true,
        });
      } catch {
        continue;
      }

      const recordCandidateFn = (
        fnName: string,
        fnNode: t.Function,
        commentOwner: t.Node,
        overrideKind?: ScannedCandidateAction["sourceKind"],
      ) => {
        const kind = overrideKind ?? candidateSourceKind;
        if (!kind) return;
        if (fnName.startsWith("_")) return;
        const isMutateName = MUTATE_FUNC_REGEX.test(fnName);
        const isQueryName = QUERY_FUNC_REGEX.test(fnName);
        const hasMutateHttp = !isQueryName && bodyContainsMutatingHttpCall(fnNode);
        if (!isMutateName && !isQueryName && !hasMutateHttp) return;

        const isGated = isMutateName || hasMutateHttp;
        rawCandidates.push({
          name: fnName,
          file: relPath,
          sourceKind: kind,
          classification: isGated ? "GATED" : "L2",
          recommendedTier: isGated
            ? "mutate"
            : /^(select|focus|flyTo|zoom|switch|open|show|toggle|locate)/i.test(
                  fnName,
                )
              ? "navigate"
              : "context",
          requiresConfirmation: isGated,
          description: extractLeadingComment(commentOwner),
          params: extractFunctionParams(fnNode.params),
        });
      };

      traverseAst(ast, {
        ImportDeclaration(path) {
          const source = path.node.source.value;
          if (source.startsWith("@inupedia/spotlight")) {
            importsSpotlight = true;
          }
          for (const engine of L3_ENGINE_PACKAGES) {
            if (engine.pattern.test(source)) {
              detectedEngines.add(engine.label);
            }
          }
        },
        ObjectExpression(path) {
          if (!isRouterCandidate) return;
          const routePath = getObjectPropLiteralString(path.node, "path");
          if (!routePath || (!routePath.startsWith("/") && !routePath.includes("/"))) {
            return;
          }
          const hasRouteShape = path.node.properties.some(
            (prop) =>
              t.isObjectProperty(prop) &&
              t.isIdentifier(prop.key) &&
              (prop.key.name === "component" ||
                prop.key.name === "redirect" ||
                prop.key.name === "children" ||
                prop.key.name === "meta"),
          );
          if (!hasRouteShape) return;
          const key = `${relPath}::${routePath}`;
          if (seenRoutes.has(key)) return;
          seenRoutes.add(key);
          const name = getObjectPropLiteralString(path.node, "name");
          const metaObj = getObjectPropObject(path.node, "meta");
          const title = metaObj
            ? getObjectPropLiteralString(metaObj, "title") ??
              getObjectPropLiteralString(metaObj, "label")
            : undefined;
          routes.push({
            path: routePath,
            ...(name ? { name } : {}),
            ...(title ? { title } : {}),
            file: relPath,
          });
        },
        ExportNamedDeclaration(path) {
          const decl = path.node.declaration;
          if (!decl) return;
          const leadingRaw = (path.node.leadingComments ?? [])
            .concat(decl.leadingComments ?? [])
            .map((c) => c.value)
            .join("\n");
          const hasSpotlightJsdoc = /@(spotlight|clientTool)\b/i.test(
            leadingRaw,
          );
          const checkJsdocTool = (fnName: string) => {
            if (!hasSpotlightJsdoc) return;
            mechanisms.add("jsdoc-@spotlight");
            const confirm = /@spotlightConfirm\b|confirm\s*:\s*true/i.test(
              leadingRaw,
            );
            const tierMatch = /@spotlightTier\s+(context|navigate|mutate)\b/i.exec(
              leadingRaw,
            );
            const tier: "context" | "navigate" | "mutate" =
              (tierMatch?.[1]?.toLowerCase() as
                | "context"
                | "navigate"
                | "mutate"
                | undefined) ??
              (confirm
                ? "mutate"
                : QUERY_FUNC_REGEX.test(fnName)
                  ? "context"
                  : "navigate");
            boundTools.push({
              name: fnName,
              file: relPath,
              mechanism: "jsdoc-@spotlight",
              tier,
              requiresConfirmation: confirm,
            });
          };

          if (t.isFunctionDeclaration(decl) && decl.id) {
            checkJsdocTool(decl.id.name);
            recordCandidateFn(decl.id.name, decl, path.node);
          } else if (t.isVariableDeclaration(decl)) {
            for (const item of decl.declarations) {
              if (
                t.isIdentifier(item.id) &&
                (t.isArrowFunctionExpression(item.init) ||
                  t.isFunctionExpression(item.init))
              ) {
                checkJsdocTool(item.id.name);
                recordCandidateFn(item.id.name, item.init, path.node);
              }
            }
          }
        },
        CallExpression(path) {
          const callee = path.node.callee;
          const calleeName = t.isIdentifier(callee)
            ? callee.name
            : t.isMemberExpression(callee) && t.isIdentifier(callee.property)
              ? callee.property.name
              : null;
          if (!calleeName) return;

          if (calleeName === "elementPlusAdapter") {
            usesElementPlusAdapter = true;
            mechanisms.add("elementPlusAdapter");
          } else if (
            calleeName === "useSpotlightReady" ||
            calleeName === "registerReadyBarrier"
          ) {
            fileHasReadyGate = true;
            readyBarriersCount += 1;
            mechanisms.add("useSpotlightReady");
          } else if (calleeName === "createSpotlight") {
            mechanisms.add("createSpotlight");
          } else if (calleeName === "useSpotlightContext") {
            mechanisms.add("useSpotlightContext");
          } else if (
            calleeName === "defineTool" ||
            calleeName === "defineClientTool"
          ) {
            manualToolWrappersCount += 1;
            mechanisms.add(calleeName);
            const firstArg = path.node.arguments[0];
            if (t.isObjectExpression(firstArg)) {
              const name =
                getObjectPropLiteralString(firstArg, "name") ??
                `tool_${boundTools.length + 1}`;
              const tierRaw = getObjectPropLiteralString(firstArg, "tier");
              const tier =
                tierRaw === "context" ||
                tierRaw === "navigate" ||
                tierRaw === "mutate"
                  ? tierRaw
                  : "navigate";
              const requiresConfirmation =
                getObjectPropBoolean(firstArg, "requiresConfirmation") ?? false;
              boundTools.push({
                name,
                file: relPath,
                mechanism: "defineTool",
                tier,
                requiresConfirmation,
              });
            }
          } else if (
            calleeName === "spotlightExpose" ||
            calleeName === "defineSpotlightBindings"
          ) {
            mechanisms.add(calleeName);
            const firstArg = path.node.arguments[0];
            if (t.isObjectExpression(firstArg)) {
              for (const prop of firstArg.properties) {
                if (!t.isObjectProperty(prop)) continue;
                const toolName = t.isIdentifier(prop.key)
                  ? prop.key.name
                  : t.isStringLiteral(prop.key)
                    ? prop.key.value
                    : null;
                if (!toolName) continue;
                let confirm = false;
                let tier: "context" | "navigate" | "mutate" =
                  MUTATE_FUNC_REGEX.test(toolName)
                    ? "mutate"
                    : QUERY_FUNC_REGEX.test(toolName)
                      ? "context"
                      : "navigate";
                if (t.isObjectExpression(prop.value)) {
                  confirm =
                    getObjectPropBoolean(prop.value, "confirm") ??
                    getObjectPropBoolean(prop.value, "requiresConfirmation") ??
                    false;
                  const explicitTier = getObjectPropLiteralString(
                    prop.value,
                    "tier",
                  );
                  if (
                    explicitTier === "context" ||
                    explicitTier === "navigate" ||
                    explicitTier === "mutate"
                  ) {
                    tier = explicitTier;
                  } else if (confirm) {
                    tier = "mutate";
                  }
                }
                boundTools.push({
                  name: toolName,
                  file: relPath,
                  mechanism:
                    calleeName === "defineSpotlightBindings"
                      ? "defineSpotlightBindings"
                      : "spotlightExpose",
                  tier,
                  requiresConfirmation: confirm,
                });
              }
            }
          } else if (calleeName === "useSpotlight") {
            mechanisms.add("useSpotlight");
            const firstArg = path.node.arguments[0];
            if (t.isObjectExpression(firstArg)) {
              const toolsObj = getObjectPropObject(firstArg, "tools") ?? firstArg;
              for (const prop of toolsObj.properties) {
                if (!t.isObjectProperty(prop)) continue;
                const toolName = t.isIdentifier(prop.key)
                  ? prop.key.name
                  : t.isStringLiteral(prop.key)
                    ? prop.key.value
                    : null;
                if (!toolName) continue;
                const confirm = t.isObjectExpression(prop.value)
                  ? (getObjectPropBoolean(prop.value, "confirm") ?? false)
                  : false;
                boundTools.push({
                  name: toolName,
                  file: relPath,
                  mechanism: "useSpotlight",
                  tier: confirm ? "mutate" : "navigate",
                  requiresConfirmation: confirm,
                });
              }
            }
          } else if (calleeName === "defineResourceProvider") {
            mechanisms.add("defineResourceProvider");
            const firstArg = path.node.arguments[0];
            if (t.isObjectExpression(firstArg)) {
              const ns =
                getObjectPropLiteralString(firstArg, "namespace") ?? "resource";
              for (const suffix of ["search", "get"]) {
                boundTools.push({
                  name: `${ns}_${suffix}`,
                  file: relPath,
                  mechanism: "defineResourceProvider",
                  tier: "context",
                  requiresConfirmation: false,
                });
              }
              const actionsObj = getObjectPropObject(firstArg, "actions");
              if (actionsObj) {
                for (const prop of actionsObj.properties) {
                  if (!t.isObjectProperty(prop)) continue;
                  const actionKey = t.isIdentifier(prop.key)
                    ? prop.key.name
                    : t.isStringLiteral(prop.key)
                      ? prop.key.value
                      : null;
                  if (!actionKey) continue;
                  const toolName = t.isObjectExpression(prop.value)
                    ? (getObjectPropLiteralString(prop.value, "toolName") ??
                      `${ns}_${actionKey}`)
                    : `${ns}_${actionKey}`;
                  const confirm = t.isObjectExpression(prop.value)
                    ? (getObjectPropBoolean(
                        prop.value,
                        "requiresConfirmation",
                      ) ??
                      getObjectPropBoolean(prop.value, "confirm") ??
                      false)
                    : false;
                  boundTools.push({
                    name: toolName,
                    file: relPath,
                    mechanism: "defineResourceProvider",
                    tier: confirm ? "mutate" : "navigate",
                    requiresConfirmation: confirm,
                  });
                }
              }
            }
          } else if (calleeName === "useSpotlightResource") {
            mechanisms.add("useSpotlightResource");
            const firstArg = path.node.arguments[0];
            if (t.isObjectExpression(firstArg)) {
              const resName =
                getObjectPropLiteralString(firstArg, "name") ?? "resource";
              for (const suffix of ["list", "inspect", "focus"]) {
                boundTools.push({
                  name: `${resName}_${suffix}`,
                  file: relPath,
                  mechanism: "useSpotlightResource",
                  tier: suffix === "focus" ? "navigate" : "context",
                  requiresConfirmation: false,
                });
              }
              const actionsObj = getObjectPropObject(firstArg, "actions");
              if (actionsObj) {
                for (const prop of actionsObj.properties) {
                  if (!t.isObjectProperty(prop)) continue;
                  const actionKey = t.isIdentifier(prop.key)
                    ? prop.key.name
                    : t.isStringLiteral(prop.key)
                      ? prop.key.value
                      : null;
                  if (!actionKey) continue;
                  const confirm = t.isObjectExpression(prop.value)
                    ? (getObjectPropBoolean(prop.value, "confirm") ?? false)
                    : false;
                  boundTools.push({
                    name: `${resName}_${actionKey}`,
                    file: relPath,
                    mechanism: "useSpotlightResource",
                    tier: confirm ? "mutate" : "navigate",
                    requiresConfirmation: confirm,
                  });
                }
              }
            }
          } else if (calleeName === "defineStore") {
            // Pinia store setup function or options actions
            const storeArg =
              path.node.arguments.length >= 2
                ? path.node.arguments[1]
                : path.node.arguments[0];
            if (
              t.isArrowFunctionExpression(storeArg) ||
              t.isFunctionExpression(storeArg)
            ) {
              if (t.isBlockStatement(storeArg.body)) {
                for (const stmt of storeArg.body.body) {
                  if (t.isFunctionDeclaration(stmt) && stmt.id) {
                    recordCandidateFn(stmt.id.name, stmt, stmt, "store");
                  } else if (t.isVariableDeclaration(stmt)) {
                    for (const item of stmt.declarations) {
                      if (
                        t.isIdentifier(item.id) &&
                        (t.isArrowFunctionExpression(item.init) ||
                          t.isFunctionExpression(item.init))
                      ) {
                        recordCandidateFn(item.id.name, item.init, stmt, "store");
                      }
                    }
                  }
                }
              }
            } else if (t.isObjectExpression(storeArg)) {
              const actionsObj = getObjectPropObject(storeArg, "actions");
              if (actionsObj) {
                for (const prop of actionsObj.properties) {
                  if (t.isObjectMethod(prop) && t.isIdentifier(prop.key)) {
                    recordCandidateFn(prop.key.name, prop, prop, "store");
                  }
                }
              }
            }
          }
        },
      });

      if (
        isRouterCandidate &&
        routes.length === 0 &&
        /import\.meta\.glob\s*\(\s*["'][^"']*views\/\*\*\/\*\.vue["']/u.test(
          scriptCode,
        )
      ) {
        for (const candidateFile of allFiles) {
          const candidateRel = toPosixPath(relative(projectRoot, candidateFile));
          if (
            !/^src\/views\/[^/]+\/index\.vue$/i.test(candidateRel) &&
            !/^src\/views\/[^/]+\.vue$/i.test(candidateRel)
          ) {
            continue;
          }
          const routePath =
            candidateRel
              .replace(/^src\/views/i, "")
              .replace(/\.vue$/i, "")
              .replace(/([a-z0-9])([A-Z])/gu, "$1-$2")
              .toLowerCase()
              .replace(/\/index$/u, "") || "/";
          const key = `${relPath}::${routePath}`;
          if (seenRoutes.has(key)) continue;
          seenRoutes.add(key);
          routes.push({
            path: routePath,
            file: candidateRel,
          });
        }
      }
    }

    if (detectedEngines.size > 0) {
      l3Modules.push({
        file: relPath,
        engines: [...detectedEngines].sort(),
        hasReadyGate: fileHasReadyGate,
      });
    }

    if (importsSpotlight || mechanisms.size > 0) {
      touchedFiles.push({
        file: relPath,
        role: classifySpotlightFileRole(relPath),
        loc: countNonEmptyLoc(rawContent),
        mechanisms: [...mechanisms].sort(),
      });
    }
  }

  const boundNamesLower = new Set(
    boundTools.map((tool) => tool.name.toLowerCase()),
  );
  const candidates: ScannedCandidateAction[] = rawCandidates.map((cand) => ({
    ...cand,
    alreadyBound: boundNamesLower.has(cand.name.toLowerCase()),
  }));

  return {
    projectRoot,
    scannedFilesCount: allFiles.length,
    routes,
    l1UiSurfaces,
    candidates,
    l3Modules,
    boundTools,
    touchedFiles,
    usesElementPlusAdapter,
    readyBarriersCount,
    manualToolWrappersCount,
    manualSkillsCount,
  };
}

interface ManifestToolEntry {
  name?: string;
  tier?: "observe" | "query" | "context" | "navigate" | "mutate";
  sideEffect?: "none" | "ui" | "external";
  riskLevel?: "low" | "medium" | "high";
  requiresConfirmation?: boolean;
  deferLoading?: boolean;
}

function readManifestIfPresent(projectRoot: string): ManifestToolEntry[] | null {
  const candidates = [
    join(projectRoot, "dist", "spotlight-client-manifest.json"),
    join(projectRoot, "dist", "spotlight-tools.manifest.json"),
    join(projectRoot, "public", "spotlight-client-manifest.json"),
    join(projectRoot, "public", "spotlight-tools.manifest.json"),
    join(projectRoot, "spotlight-client-manifest.json"),
    join(projectRoot, "spotlight-tools.manifest.json"),
  ];
  for (const manifestPath of candidates) {
    if (!existsSync(manifestPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        tools?: ManifestToolEntry[];
      };
      if (Array.isArray(parsed.tools)) {
        return parsed.tools;
      }
    } catch {
      // Fall back to static scan
    }
  }
  return null;
}

function measureSpotlightBundleBytes(projectRoot: string): {
  rawBytes: number | null;
  gzipBytes: number | null;
  files: string[];
} {
  const assetsDir = join(projectRoot, "dist", "assets");
  if (!existsSync(assetsDir)) {
    return { rawBytes: null, gzipBytes: null, files: [] };
  }
  let entries: string[];
  try {
    entries = readdirSync(assetsDir);
  } catch {
    return { rawBytes: null, gzipBytes: null, files: [] };
  }
  const matchedFiles: string[] = [];
  let rawTotal = 0;
  let gzipTotal = 0;

  for (const name of entries) {
    if (!/\.(js|css)$/i.test(name)) continue;
    const fullPath = join(assetsDir, name);
    let st;
    try {
      st = statSync(fullPath);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    const isSpotlightNamed = /spotlight/i.test(name);
    let buf: Buffer | null = null;
    if (isSpotlightNamed) {
      buf = readFileSync(fullPath);
    } else if (name.endsWith(".js") && st.size < 4_000_000) {
      const text = readFileSync(fullPath, "utf8");
      if (text.includes("inupedia-spotlight-root") || text.includes("/v1/sessions")) {
        // Only count dedicated spotlight chunks, skip monolithic index chunk if > 600KB mixed app bundle
        if (st.size <= 600_000) {
          buf = Buffer.from(text, "utf8");
        }
      }
    }
    if (buf) {
      matchedFiles.push(`dist/assets/${name}`);
      rawTotal += buf.byteLength;
      gzipTotal += gzipSync(buf).byteLength;
    }
  }

  if (matchedFiles.length === 0) {
    return { rawBytes: null, gzipBytes: null, files: [] };
  }
  return {
    rawBytes: rawTotal,
    gzipBytes: gzipTotal,
    files: matchedFiles.sort(),
  };
}

export function generateIntegrationCostReport(
  options: ScanProjectCapabilitiesOptions,
): SpotlightIntegrationCostReport {
  const scan = scanProjectCapabilities(options);
  const manifestTools = readManifestIfPresent(scan.projectRoot);

  const businessFiles = scan.touchedFiles
    .filter((item) => item.role === "business")
    .map((item) => item.file);
  const entryFiles = scan.touchedFiles
    .filter((item) => item.role === "entry")
    .map((item) => item.file);
  const configTouches = scan.touchedFiles.filter(
    (item) => item.role === "config",
  );
  const spotlightIntegrationLoc = configTouches.reduce(
    (sum, item) => sum + item.loc,
    0,
  );

  const toolsByTier = { context: 0, navigate: 0, mutate: 0 };
  let deferredToolsCount = 0;
  const unconfirmedMutateTools: string[] = [];

  if (manifestTools) {
    for (const tool of manifestTools) {
      const tier = tool.tier ?? (tool.sideEffect === "none" ? "query" : "navigate");
      if (tier === "observe" || tier === "query" || tier === "context") {
        toolsByTier.context += 1;
      } else if (tier === "mutate") {
        toolsByTier.mutate += 1;
      } else {
        toolsByTier.navigate += 1;
      }
      if (tool.deferLoading) deferredToolsCount += 1;
      if (
        (tier === "mutate" || tool.riskLevel === "high") &&
        tool.requiresConfirmation !== true &&
        tool.name
      ) {
        unconfirmedMutateTools.push(tool.name);
      }
    }
  } else {
    for (const tool of scan.boundTools) {
      toolsByTier[tool.tier] += 1;
      if (tool.tier === "mutate" && !tool.requiresConfirmation) {
        unconfirmedMutateTools.push(tool.name);
      }
    }
  }

  const registeredToolsTotal = manifestTools
    ? manifestTools.length
    : scan.boundTools.length;

  const l1SafeUiWidgetsCount = scan.l1UiSurfaces.reduce(
    (sum, item) => sum + item.components.length,
    0,
  );
  const gatedTemplateButtonsCount = scan.l1UiSurfaces.reduce(
    (sum, item) => sum + item.gatedButtons.length,
    0,
  );
  const l2UnboundCandidatesCount = scan.candidates.filter(
    (c) => c.classification === "L2" && !c.alreadyBound,
  ).length;
  const gatedCandidatesCount = scan.candidates.filter(
    (c) => c.classification === "GATED",
  ).length;

  const bundle = measureSpotlightBundleBytes(scan.projectRoot);

  return {
    projectRoot: scan.projectRoot,
    generatedAt: new Date().toISOString(),
    metrics: {
      modifiedBusinessFilesCount: businessFiles.length,
      modifiedBusinessFiles: businessFiles,
      entryBootstrapFilesCount: entryFiles.length,
      entryBootstrapFiles: entryFiles,
      spotlightConfigFilesCount: configTouches.length,
      spotlightConfigFiles: configTouches.map((c) => c.file),
      spotlightIntegrationLoc,
      manualToolWrappersCount: scan.manualToolWrappersCount,
      manualSkillsCount: scan.manualSkillsCount,
      registeredToolsTotal,
      registeredToolsSource: manifestTools ? "manifest" : "static-source",
      toolsByTier,
      deferredToolsCount,
      unconfirmedMutateToolsCount: unconfirmedMutateTools.length,
      unconfirmedMutateTools,
      l0RoutesCount: scan.routes.length,
      l1CoveredViewsCount: scan.l1UiSurfaces.length,
      l1SafeUiWidgetsCount,
      usesElementPlusAdapter: scan.usesElementPlusAdapter,
      l2BoundToolsCount: toolsByTier.context + toolsByTier.navigate,
      l2UnboundCandidatesCount,
      gatedCandidatesCount,
      gatedTemplateButtonsCount,
      l3EngineModulesCount: scan.l3Modules.length,
      readyBarriersCount: scan.readyBarriersCount,
      spotlightBundleRawBytes: bundle.rawBytes,
      spotlightBundleGzipBytes: bundle.gzipBytes,
      spotlightBundleFiles: bundle.files,
    },
    scan,
  };
}

function formatBytes(bytes: number | null): string {
  if (bytes === null) return "N/A (run `vite build` to measure)";
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function formatIntegrationCostReportMarkdown(
  report: SpotlightIntegrationCostReport,
): string {
  const m = report.metrics;
  const lines: string[] = [
    "# Spotlight 1.0 Integration Cost & Capability Audit Report",
    "",
    `- **Project Root**: \`${report.projectRoot}\``,
    `- **Generated At**: \`${report.generatedAt}\``,
    `- **Scanned Source Files**: \`${report.scan.scannedFilesCount}\``,
    "",
    "## 1. 11-Point Integration Cost Scorecard",
    "",
    "| # | Metric | Value | Notes |",
    "| - | ------ | ----- | ----- |",
    `| 1 | Business Source Files Modified | **${m.modifiedBusinessFilesCount}** | ${m.modifiedBusinessFilesCount === 0 ? "Zero business file invasion (centralized mode)" : m.modifiedBusinessFiles.map((f) => `\`${f}\``).join(", ")} |`,
    `| 2 | Spotlight Config / Adapter Files | **${m.spotlightConfigFilesCount}** (\`${m.spotlightIntegrationLoc} LOC\`) | Entry bootstrap: ${m.entryBootstrapFiles.length > 0 ? m.entryBootstrapFiles.map((f) => `\`${f}\``).join(", ") : "none"} |`,
    `| 3 | Manual \`defineTool\` Wrappers | **${m.manualToolWrappersCount}** | Prefer \`defineSpotlightBindings\` / \`spotlightExpose\` / \`useSpotlightResource\` |`,
    `| 4 | Manual \`SKILL.md\` Files | **${m.manualSkillsCount}** | Spotlight 1.0 DSH uses native tool discovery without mandatory skills |`,
    `| 5 | Registered Tools (${m.registeredToolsSource}) | **${m.registeredToolsTotal}** | \`context: ${m.toolsByTier.context}\`, \`navigate: ${m.toolsByTier.navigate}\`, \`mutate: ${m.toolsByTier.mutate}\` (\`deferLoading: ${m.deferredToolsCount}\`) |`,
    `| 6 | Unconfirmed \`mutate\` / High-Risk Tools | **${m.unconfirmedMutateToolsCount}** | ${m.unconfirmedMutateToolsCount === 0 ? "All mutate tools enforce `requiresConfirmation: true`" : m.unconfirmedMutateTools.map((t) => `\`${t}\``).join(", ")} |`,
    `| 7 | L0 Routes Discovered | **${m.l0RoutesCount}** | Auto-wired into \`navigateToRoute\` + dynamic post-login router sync |`,
    `| 8 | L1 Element Plus UI Views | **${m.l1CoveredViewsCount}** (\`${m.l1SafeUiWidgetsCount}\` widgets) | \`elementPlusAdapter\`: **${m.usesElementPlusAdapter ? "enabled" : "not enabled"}** |`,
    `| 9 | L2 Domain Read/UI Capabilities | **${m.l2BoundToolsCount}** bound / **${m.l2UnboundCandidatesCount}** candidates | Candidate store/API query functions detected statically |`,
    `| 10 | GATED High-Risk Candidates | **${m.gatedCandidatesCount}** fns / **${m.gatedTemplateButtonsCount}** danger-submit btns | Default-denied until explicitly exposed with \`confirm: true\` |`,
    `| 11 | L3 Heavy Engine Modules & Bundle | **${m.l3EngineModulesCount}** L3 files (\`${m.readyBarriersCount}\` \`useSpotlightReady\`) | Spotlight chunks: raw **${formatBytes(m.spotlightBundleRawBytes)}**, gzip **${formatBytes(m.spotlightBundleGzipBytes)}** |`,
    "",
  ];

  if (report.scan.l3Modules.length > 0) {
    lines.push("## 2. L3 Heavy Canvas / GIS / BIM / 3D Modules", "");
    for (const mod of report.scan.l3Modules) {
      lines.push(
        `- \`${mod.file}\` — engines: ${mod.engines.map((e) => `\`${e}\``).join(", ")} | ready barrier: **${mod.hasReadyGate ? "yes" : "recommended (`useSpotlightReady`)"}**`,
      );
    }
    lines.push("");
  }

  const unboundL2 = report.scan.candidates
    .filter((c) => c.classification === "L2" && !c.alreadyBound)
    .slice(0, 15);
  if (unboundL2.length > 0) {
    lines.push("## 3. Top Unbound L2 Read / Query Candidates (Zero-Diff via `spotlight.config.ts`)", "");
    for (const cand of unboundL2) {
      const sig = cand.params.map((p) => `${p.name}${p.required ? "" : "?"}: ${p.type}`).join(", ");
      lines.push(
        `- \`${cand.name}(${sig})\` in \`${cand.file}\` (\`${cand.sourceKind}\`, tier: \`${cand.recommendedTier}\`)`,
      );
    }
    lines.push("");
  }

  const gatedSample = report.scan.candidates
    .filter((c) => c.classification === "GATED")
    .slice(0, 15);
  if (gatedSample.length > 0) {
    lines.push("## 4. GATED Mutating Candidates (Default-Denied; Require `confirm: true` if Exposed)", "");
    for (const cand of gatedSample) {
      lines.push(
        `- \`${cand.name}\` in \`${cand.file}\` (\`${cand.sourceKind}\`, bound: **${cand.alreadyBound ? "yes" : "no (blocked)"}**)`,
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}
