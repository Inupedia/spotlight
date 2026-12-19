import { parse } from "@babel/parser";
import traverseImport from "@babel/traverse";
import * as t from "@babel/types";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { gzipSync } from "node:zlib";
import type { SpotlightDiagnosticV1 } from "@inupedia/spotlight-protocol";
import {
  detectSensitiveCandidate,
  scanMultiFrameworkSource,
  scanOpenApiCandidates,
} from "./multiFrameworkDiscovery.js";

const traverseAst = ((
  traverseImport as unknown as { default?: typeof traverseImport }
).default ?? traverseImport) as typeof traverseImport;

export type CapabilityClassificationLevel =
  | "L0"
  | "L1"
  | "L2"
  | "UNCERTAIN"
  | "GATED"
  | "L3";

export type CandidateRiskCategory =
  | "safe_navigation"
  | "safe_readonly"
  | "uncertain"
  | "explicit_write"
  | "high_risk";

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
  /** Exported Pinia store hook name (e.g. `useProjectStore`) when `sourceKind === "store"`. */
  storeExportName?: string;
  classification: "L2" | "UNCERTAIN" | "GATED";
  riskCategory: CandidateRiskCategory;
  sideEffectSignals?: string[];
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
  role: "entry" | "config" | "generated" | "business";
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
  diagnostics?: SpotlightDiagnosticV1[];
}

export interface ScanProjectCapabilitiesOptions {
  projectRoot: string;
}

export interface GenerateIntegrationCostReportOptions
  extends ScanProjectCapabilitiesOptions {
  /**
   * Optional Git baseline ref/commit (e.g. `"HEAD~1"`, `"main"`, or pre-integration SHA).
   * When provided, computes authoritative Git-diff metrics (`git diff --numstat <gitBase>`)
   * so refactored business code cannot hide behind zero `@inupedia/spotlight` imports.
   */
  gitBase?: string;
}

export interface SpotlightGitBaselineDiff {
  baseRef: string;
  modifiedBusinessFilesCount: number;
  modifiedBusinessFiles: string[];
  businessLinesAdded: number;
  businessLinesDeleted: number;
  entryFilesModified: string[];
  entryLinesAdded: number;
  handwrittenConfigFiles: string[];
  handwrittenConfigLinesAdded: number;
  generatedFiles: string[];
  generatedCodeLinesAdded: number;
}

export interface SpotlightIntegrationCostReport {
  projectRoot: string;
  generatedAt: string;
  gitDiff: SpotlightGitBaselineDiff | null;
  metrics: {
    /** 1. Business source files modified (from Git Diff when `--base` is provided, else AST SDK reference count). */
    modifiedBusinessFilesCount: number;
    modifiedBusinessFiles: string[];
    /** AST-level count of business source files directly importing Spotlight. */
    sdkReferencedBusinessFilesCount: number;
    sdkReferencedBusinessFiles: string[];
    /** Entry bootstrap files (e.g. src/main.ts, src/App.vue). */
    entryBootstrapFilesCount: number;
    entryBootstrapFiles: string[];
    /** 2. Dedicated Spotlight handwritten config/integration files & total LOC. */
    spotlightConfigFilesCount: number;
    spotlightConfigFiles: string[];
    spotlightIntegrationLoc: number;
    /** Auto-generated Spotlight binding files & total LOC (e.g. spotlight.generated.ts). */
    generatedBindingFilesCount: number;
    generatedBindingFiles: string[];
    generatedBindingsLoc: number;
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
    /** 9. L2 bound vs candidate read/UI actions (+ uncertain candidates held for review). */
    l2BoundToolsCount: number;
    l2UnboundCandidatesCount: number;
    uncertainCandidatesCount: number;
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

const HIGH_RISK_FUNC_REGEX =
  /^(delete|remove|drop|clear|wipe|destroy|purge|pay|transfer|refund|approve|reject|audit|revoke|reset|terminate|ban)/i;

const HIGH_RISK_DOMAIN_REGEX =
  /(^|\/|-|_)(auth|login|logout|token|password|secret|payment|billing|refund)(\/|-|_|\.)/i;

const MUTATE_FUNC_REGEX =
  /^(create|add|insert|update|edit|patch|save|submit|delete|remove|drop|clear|wipe|approve|reject|audit|pay|transfer|publish|unpublish|reset|cancel|bind|unbind|upload|import|assign|revoke|archive)/i;

const NAV_FUNC_REGEX =
  /^(select|focus|flyTo|zoom|switch|open|show|toggle|preview|locate|highlight|navigate|goto|panTo)/i;

const QUERY_FUNC_REGEX =
  /^(get|list|query|search|fetch|find|load|read|count|stat|inspect|check|filter|sort|select|focus|flyTo|zoom|switch|open|show|toggle|preview|locate|highlight)/i;

const AMBIGUOUS_FUNC_REGEX =
  /^(process|execute|handle|on[A-Z_]|request|run|dispatch|perform|trigger|invoke|do[A-Z_]|sync|apply|export)/u;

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
      "spotlight.generated.ts",
      "spotlight.generated.mts",
      "spotlight.generated.js",
      "spotlight.generated.mjs",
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
): "entry" | "config" | "generated" | "business" {
  const norm = relPath.toLowerCase();
  if (
    /^spotlight\.generated\.[cm]?[jt]s$/i.test(norm) ||
    /\.spotlight\.generated\.[cm]?[jt]s$/i.test(norm) ||
    /(^|\/)spotlight\/generated\.[cm]?[jt]s$/i.test(norm)
  ) {
    return "generated";
  }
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
      let inferredType = formatTsType(param.left.typeAnnotation);
      if (inferredType === "unknown") {
        if (t.isNumericLiteral(param.right)) inferredType = "number";
        else if (t.isStringLiteral(param.right) || t.isTemplateLiteral(param.right)) inferredType = "string";
        else if (t.isBooleanLiteral(param.right)) inferredType = "boolean";
        else if (t.isArrayExpression(param.right)) inferredType = "array";
        else if (t.isObjectExpression(param.right)) inferredType = "object";
      }
      out.push({
        name: param.left.name,
        type: inferredType,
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

function extractStaticStringExpr(node: t.Node | null | undefined): string | null {
  if (!node) return null;
  if (t.isStringLiteral(node)) return node.value;
  if (t.isTemplateLiteral(node)) {
    return node.quasis.map((q) => q.value.raw).join("*");
  }
  if (t.isBinaryExpression(node) && node.operator === "+") {
    const left = extractStaticStringExpr(node.left) ?? "";
    const right = extractStaticStringExpr(node.right) ?? "";
    return `${left}${right}` || null;
  }
  return null;
}

const POST_HIGH_RISK_URL_REGEX =
  /(?:^|\/|-|_)(delete|remove|drop|wipe|destroy|purge|pay|payment|transfer|refund|approve|reject|audit|revoke|reset)(?:\/|$|\?|-|_)/i;
const POST_WRITE_URL_REGEX =
  /(?:^|\/|-|_)(create|add|insert|update|edit|patch|save|submit|upload|import|publish|unpublish|archive|bind|unbind|assign|cancel)(?:\/|$|\?|-|_)/i;
const POST_READ_QUERY_URL_REGEX =
  /(?:^|\/|-|_)(query|search|list|page|find|get|fetch|read|count|stat|stats|detail|details|info|tree|options|suggest|check|inspect)(?:\/|$|\?|-|_)/i;

function classifyPostUrlSignal(url: string | null): string {
  if (!url) return "http:POST_UNKNOWN";
  if (POST_HIGH_RISK_URL_REGEX.test(url)) return "http:POST_HIGH_RISK";
  if (POST_WRITE_URL_REGEX.test(url)) return "http:POST_WRITE";
  if (POST_READ_QUERY_URL_REGEX.test(url)) return "http:POST_READ_QUERY";
  return "http:POST_UNKNOWN";
}

/**
 * 5-tier AST side-effect & semantic risk analyzer.
 * NEVER skips function body inspection when a function name starts with `get` / `query`.
 */
export function analyzeFunctionRisk(
  fnName: string,
  relPath: string,
  fnNode: t.Function,
): {
  riskCategory: CandidateRiskCategory;
  classification: "L2" | "UNCERTAIN" | "GATED";
  recommendedTier: "context" | "navigate" | "mutate";
  requiresConfirmation: boolean;
  signals: string[];
} | null {
  const sensitiveCheck = detectSensitiveCandidate(fnName, relPath, fnNode);
  if (sensitiveCheck.sensitive) {
    return {
      riskCategory: "high_risk",
      classification: "GATED",
      recommendedTier: "mutate",
      requiresConfirmation: true,
      signals: sensitiveCheck.signals,
    };
  }
  const signals = new Set<string>();

  const inspectSubtree = (rootNode: t.Node | null | undefined) => {
    if (!rootNode) return;
    const visitNode = (node: t.Node) => {
      if (t.isCallExpression(node)) {
        const callee = node.callee;
        if (t.isMemberExpression(callee) && t.isIdentifier(callee.property)) {
          const prop = callee.property.name;
          const lowerProp = prop.toLowerCase();
          const objName = t.isIdentifier(callee.object) ? callee.object.name : "";

          if (
            (objName === "localStorage" || objName === "sessionStorage") &&
            (prop === "setItem" || prop === "removeItem" || prop === "clear")
          ) {
            signals.add("storage:mutate");
          } else if (lowerProp === "delete") {
            // Distinguish Set/Map.delete on local state vs HTTP client .delete("/url")
            const arg0 = extractStaticStringExpr(node.arguments[0]);
            if (
              arg0?.includes("/") ||
              /^(axios|http|api|client|request|service|\$http)$/i.test(objName)
            ) {
              signals.add("http:DELETE");
            }
          } else if (lowerProp === "put" || lowerProp === "patch") {
            signals.add("http:PUT_PATCH");
          } else if (lowerProp === "post") {
            const url = extractStaticStringExpr(node.arguments[0]);
            signals.add(classifyPostUrlSignal(url));
          } else if (lowerProp === "get" || lowerProp === "head") {
            const arg0 = extractStaticStringExpr(node.arguments[0]);
            if (arg0?.includes("/")) signals.add("http:GET");
          } else if (HIGH_RISK_FUNC_REGEX.test(prop) && prop !== fnName) {
            signals.add(`call:${prop}`);
          } else if (MUTATE_FUNC_REGEX.test(prop) && prop !== fnName) {
            signals.add(`call_write:${prop}`);
          }
        } else if (t.isIdentifier(callee)) {
          const name = callee.name;
          if (/^(fetch|request|http|axios|apiRequest)$/i.test(name)) {
            let method: string | null = null;
            let url: string | null = extractStaticStringExpr(node.arguments[0]);
            for (const arg of node.arguments) {
              if (t.isObjectExpression(arg)) {
                const m = getObjectPropLiteralString(arg, "method");
                if (m) method = m.toUpperCase();
                const u = getObjectPropLiteralString(arg, "url");
                if (u) url = u;
              }
            }
            if (method === "DELETE") signals.add("http:DELETE");
            else if (method === "PUT" || method === "PATCH") signals.add("http:PUT_PATCH");
            else if (method === "POST") signals.add(classifyPostUrlSignal(url));
            else if (method === "GET") signals.add("http:GET");
            else if (!method) signals.add("http:GENERIC_REQUEST");
          } else if (HIGH_RISK_FUNC_REGEX.test(name) && name !== fnName) {
            signals.add(`call:${name}`);
          } else if (MUTATE_FUNC_REGEX.test(name) && name !== fnName) {
            signals.add(`call_write:${name}`);
          }
        }
      } else if (t.isAssignmentExpression(node)) {
        if (
          t.isMemberExpression(node.left) &&
          t.isIdentifier(node.left.object) &&
          t.isIdentifier(node.left.property) &&
          node.left.object.name === "document" &&
          node.left.property.name === "cookie"
        ) {
          signals.add("cookie:mutate");
        }
      }

      for (const key of t.VISITOR_KEYS[node.type] ?? []) {
        const child = (node as unknown as Record<string, unknown>)[key];
        if (Array.isArray(child)) {
          for (const item of child) {
            if (item && typeof item === "object" && "type" in item) {
              visitNode(item as t.Node);
            }
          }
        } else if (child && typeof child === "object" && "type" in child) {
          visitNode(child as t.Node);
        }
      }
    };
    visitNode(rootNode);
  };

  inspectSubtree(fnNode.body);

  const signalList = [...signals];
  const hasHighRiskSignal = signalList.some(
    (s) => s === "http:DELETE" || s === "http:POST_HIGH_RISK" || s.startsWith("call:"),
  );
  const hasWriteSignal = signalList.some(
    (s) =>
      s === "http:PUT_PATCH" ||
      s === "http:POST_WRITE" ||
      s === "storage:mutate" ||
      s === "cookie:mutate" ||
      s.startsWith("call_write:"),
  );
  const hasAmbiguousSignal = signalList.some(
    (s) => s === "http:POST_UNKNOWN" || s === "http:GENERIC_REQUEST",
  );

  const isHighRiskNameOrPath =
    HIGH_RISK_FUNC_REGEX.test(fnName) || HIGH_RISK_DOMAIN_REGEX.test(`${relPath}/${fnName}`);
  const isMutateName = MUTATE_FUNC_REGEX.test(fnName);
  const isNavName = NAV_FUNC_REGEX.test(fnName);
  const isQueryName = QUERY_FUNC_REGEX.test(fnName);
  const isAmbiguousName = AMBIGUOUS_FUNC_REGEX.test(fnName);

  if (isHighRiskNameOrPath || hasHighRiskSignal) {
    return {
      riskCategory: "high_risk",
      classification: "GATED",
      recommendedTier: "mutate",
      requiresConfirmation: true,
      signals: signalList,
    };
  }

  if (isMutateName || hasWriteSignal) {
    return {
      riskCategory: "explicit_write",
      classification: "GATED",
      recommendedTier: "mutate",
      requiresConfirmation: true,
      signals: signalList,
    };
  }

  if (hasAmbiguousSignal || isAmbiguousName) {
    return {
      riskCategory: "uncertain",
      classification: "UNCERTAIN",
      recommendedTier: "context",
      requiresConfirmation: false,
      signals: signalList,
    };
  }

  if (isNavName) {
    return {
      riskCategory: "safe_navigation",
      classification: "L2",
      recommendedTier: "navigate",
      requiresConfirmation: false,
      signals: signalList,
    };
  }

  if (isQueryName) {
    return {
      riskCategory: "safe_readonly",
      classification: "L2",
      recommendedTier: "context",
      requiresConfirmation: false,
      signals: signalList,
    };
  }

  return null;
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
        storeExportName?: string,
      ) => {
        const kind = overrideKind ?? candidateSourceKind;
        if (!kind) return;
        if (fnName.startsWith("_")) return;
        const risk = analyzeFunctionRisk(fnName, relPath, fnNode);
        if (!risk) return;

        rawCandidates.push({
          name: fnName,
          file: relPath,
          sourceKind: kind,
          ...(storeExportName ? { storeExportName } : {}),
          classification: risk.classification,
          riskCategory: risk.riskCategory,
          ...(risk.signals.length > 0 ? { sideEffectSignals: risk.signals } : {}),
          recommendedTier: risk.recommendedTier,
          requiresConfirmation: risk.requiresConfirmation,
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
            let storeExportName: string | undefined;
            if (
              path.parentPath.isVariableDeclarator() &&
              t.isIdentifier(path.parentPath.node.id) &&
              path.parentPath.parentPath.isVariableDeclaration() &&
              path.parentPath.parentPath.parentPath.isExportNamedDeclaration()
            ) {
              storeExportName = path.parentPath.node.id.name;
            }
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
                    recordCandidateFn(
                      stmt.id.name,
                      stmt,
                      stmt,
                      "store",
                      storeExportName,
                    );
                  } else if (t.isVariableDeclaration(stmt)) {
                    for (const item of stmt.declarations) {
                      if (
                        t.isIdentifier(item.id) &&
                        (t.isArrowFunctionExpression(item.init) ||
                          t.isFunctionExpression(item.init))
                      ) {
                        recordCandidateFn(
                          item.id.name,
                          item.init,
                          stmt,
                          "store",
                          storeExportName,
                        );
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
                    recordCandidateFn(
                      prop.key.name,
                      prop,
                      prop,
                      "store",
                      storeExportName,
                    );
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
  const scanDiagnostics: SpotlightDiagnosticV1[] = [];
  for (const absFile of allFiles) {
    const rel = toPosixPath(relative(projectRoot, absFile));
    if (isTestFile(rel) || !/\.[cm]?[jt]sx?$/i.test(rel)) continue;
    let src = "";
    try {
      src = readFileSync(absFile, "utf8");
    } catch {
      continue;
    }
    const mf = scanMultiFrameworkSource(rel, src);
    for (const r of mf.routes) {
      const k = `${r.file}::${r.path}`;
      if (!seenRoutes.has(k)) {
        seenRoutes.add(k);
        routes.push(r);
      }
    }
    for (const c of mf.candidates) {
      const exists = rawCandidates.some(
        (existing) => existing.file === c.file && existing.name === c.name,
      );
      if (!exists) rawCandidates.push(c);
    }
    scanDiagnostics.push(...mf.diagnostics);
  }
  const openApi = scanOpenApiCandidates(projectRoot);
  for (const c of openApi.candidates) {
    const exists = rawCandidates.some(
      (existing) => existing.file === c.file && existing.name === c.name,
    );
    if (!exists) rawCandidates.push(c);
  }
  scanDiagnostics.push(...openApi.diagnostics);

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
    diagnostics: scanDiagnostics,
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

function computeGitBaselineDiff(
  projectRoot: string,
  gitBase?: string,
): SpotlightGitBaselineDiff | null {
  const baseRef = gitBase?.trim();
  if (!baseRef) return null;
  if (!existsSync(join(projectRoot, ".git"))) return null;

  const isSourceOrIntegrationFile = (relPath: string): boolean => {
    if (isTestFile(relPath) || /\.d\.[cm]?ts$/i.test(relPath)) return false;
    if (/^spotlight\.(config|generated)\.[cm]?[jt]s$/i.test(relPath)) {
      return true;
    }
    if (!relPath.startsWith("src/")) return false;
    const ext = extname(relPath).toLowerCase();
    return (
      ext === ".ts" ||
      ext === ".tsx" ||
      ext === ".js" ||
      ext === ".jsx" ||
      ext === ".mts" ||
      ext === ".mjs" ||
      ext === ".vue"
    );
  };

  try {
    const diffOut = execFileSync(
      "git",
      ["diff", "--numstat", baseRef],
      { cwd: projectRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const untrackedOut = execFileSync(
      "git",
      ["ls-files", "--others", "--exclude-standard"],
      { cwd: projectRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );

    const fileStats = new Map<string, { added: number; deleted: number }>();

    for (const line of diffOut.split(/\r?\n/u)) {
      if (!line.trim()) continue;
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      const added = Number.parseInt(parts[0] ?? "0", 10);
      const deleted = Number.parseInt(parts[1] ?? "0", 10);
      const rawPath = parts[parts.length - 1]?.trim() ?? "";
      const relPath = rawPath.includes(" => ")
        ? rawPath.split(" => ").pop()!.replace(/[{}]/gu, "").trim()
        : rawPath;
      if (!relPath || !isSourceOrIntegrationFile(relPath)) continue;
      fileStats.set(relPath, {
        added: Number.isFinite(added) ? added : 0,
        deleted: Number.isFinite(deleted) ? deleted : 0,
      });
    }

    for (const line of untrackedOut.split(/\r?\n/u)) {
      const relPath = line.trim();
      if (!relPath || fileStats.has(relPath)) continue;
      if (!isSourceOrIntegrationFile(relPath)) continue;
      let added = 0;
      try {
        added = countNonEmptyLoc(readFileSync(join(projectRoot, relPath), "utf8"));
      } catch {
        added = 0;
      }
      fileStats.set(relPath, { added, deleted: 0 });
    }

    const modifiedBusinessFiles: string[] = [];
    let businessLinesAdded = 0;
    let businessLinesDeleted = 0;
    const entryFilesModified: string[] = [];
    let entryLinesAdded = 0;
    const handwrittenConfigFiles: string[] = [];
    let handwrittenConfigLinesAdded = 0;
    const generatedFiles: string[] = [];
    let generatedCodeLinesAdded = 0;

    for (const [relPath, stat] of [...fileStats.entries()].sort((a, b) =>
      a[0].localeCompare(b[0]),
    )) {
      const role = classifySpotlightFileRole(relPath);
      if (role === "generated") {
        generatedFiles.push(relPath);
        generatedCodeLinesAdded += stat.added;
      } else if (role === "config") {
        handwrittenConfigFiles.push(relPath);
        handwrittenConfigLinesAdded += stat.added;
      } else if (role === "entry") {
        entryFilesModified.push(relPath);
        entryLinesAdded += stat.added;
      } else {
        modifiedBusinessFiles.push(relPath);
        businessLinesAdded += stat.added;
        businessLinesDeleted += stat.deleted;
      }
    }

    return {
      baseRef,
      modifiedBusinessFilesCount: modifiedBusinessFiles.length,
      modifiedBusinessFiles,
      businessLinesAdded,
      businessLinesDeleted,
      entryFilesModified,
      entryLinesAdded,
      handwrittenConfigFiles,
      handwrittenConfigLinesAdded,
      generatedFiles,
      generatedCodeLinesAdded,
    };
  } catch {
    return null;
  }
}

export function generateIntegrationCostReport(
  options: GenerateIntegrationCostReportOptions,
): SpotlightIntegrationCostReport {
  const scan = scanProjectCapabilities(options);
  const manifestTools = readManifestIfPresent(scan.projectRoot);
  const gitDiff = computeGitBaselineDiff(scan.projectRoot, options.gitBase);

  const sdkReferencedBusinessFiles = scan.touchedFiles
    .filter((item) => item.role === "business")
    .map((item) => item.file);
  const entryFiles = scan.touchedFiles
    .filter((item) => item.role === "entry")
    .map((item) => item.file);
  const configTouches = scan.touchedFiles.filter(
    (item) => item.role === "config",
  );
  const generatedTouches = scan.touchedFiles.filter(
    (item) => item.role === "generated",
  );
  const spotlightIntegrationLoc = configTouches.reduce(
    (sum, item) => sum + item.loc,
    0,
  );
  const generatedBindingsLoc = generatedTouches.reduce(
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
  const uncertainCandidatesCount = scan.candidates.filter(
    (c) => c.classification === "UNCERTAIN" && !c.alreadyBound,
  ).length;
  const gatedCandidatesCount = scan.candidates.filter(
    (c) => c.classification === "GATED",
  ).length;

  const bundle = measureSpotlightBundleBytes(scan.projectRoot);
  const effectiveBusinessFiles = gitDiff
    ? gitDiff.modifiedBusinessFiles
    : sdkReferencedBusinessFiles;

  return {
    projectRoot: scan.projectRoot,
    generatedAt: new Date().toISOString(),
    gitDiff,
    metrics: {
      modifiedBusinessFilesCount: effectiveBusinessFiles.length,
      modifiedBusinessFiles: effectiveBusinessFiles,
      sdkReferencedBusinessFilesCount: sdkReferencedBusinessFiles.length,
      sdkReferencedBusinessFiles,
      entryBootstrapFilesCount: entryFiles.length,
      entryBootstrapFiles: entryFiles,
      spotlightConfigFilesCount: configTouches.length,
      spotlightConfigFiles: configTouches.map((c) => c.file),
      spotlightIntegrationLoc,
      generatedBindingFilesCount: generatedTouches.length,
      generatedBindingFiles: generatedTouches.map((g) => g.file),
      generatedBindingsLoc,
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
      uncertainCandidatesCount,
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
  const g = report.gitDiff;
  const businessSourceNote = g
    ? `Git diff vs \`${g.baseRef}\` (+${g.businessLinesAdded}/-${g.businessLinesDeleted} lines); AST SDK refs: ${m.sdkReferencedBusinessFilesCount}`
    : m.modifiedBusinessFilesCount === 0
      ? "Zero AST SDK references in business files (pass `--base <sha>` for Git diff audit)"
      : m.modifiedBusinessFiles.map((f) => `\`${f}\``).join(", ");

  const lines: string[] = [
    "# Spotlight 1.0 Integration Cost & Capability Audit Report",
    "",
    `- **Project Root**: \`${report.projectRoot}\``,
    `- **Generated At**: \`${report.generatedAt}\``,
    `- **Scanned Source Files**: \`${report.scan.scannedFilesCount}\``,
    ...(g ? [`- **Git Baseline**: \`${g.baseRef}\``] : []),
    "",
    "## 1. 11-Point Integration Cost Scorecard",
    "",
    "| # | Metric | Value | Notes |",
    "| - | ------ | ----- | ----- |",
    `| 1 | Business Source Files Modified | **${m.modifiedBusinessFilesCount}** | ${businessSourceNote} |`,
    `| 2 | Spotlight Config & Generated LOC | **${m.spotlightConfigFilesCount}** manual (\`${m.spotlightIntegrationLoc} LOC\`) / **${m.generatedBindingFilesCount}** gen (\`${m.generatedBindingsLoc} LOC\`) | Entry bootstrap: ${m.entryBootstrapFiles.length > 0 ? m.entryBootstrapFiles.map((f) => `\`${f}\``).join(", ") : "none"} |`,
    `| 3 | Manual \`defineTool\` Wrappers | **${m.manualToolWrappersCount}** | Prefer \`spotlight generate\` + \`defineSpotlightBindings\` overrides |`,
    `| 4 | Manual \`SKILL.md\` Files | **${m.manualSkillsCount}** | Spotlight 1.0 DSH uses native tool discovery without mandatory skills |`,
    `| 5 | Registered Tools (${m.registeredToolsSource}) | **${m.registeredToolsTotal}** | \`context: ${m.toolsByTier.context}\`, \`navigate: ${m.toolsByTier.navigate}\`, \`mutate: ${m.toolsByTier.mutate}\` (\`deferLoading: ${m.deferredToolsCount}\`) |`,
    `| 6 | Unconfirmed \`mutate\` / High-Risk Tools | **${m.unconfirmedMutateToolsCount}** | ${m.unconfirmedMutateToolsCount === 0 ? "All mutate tools enforce `requiresConfirmation: true`" : m.unconfirmedMutateTools.map((t) => `\`${t}\``).join(", ")} |`,
    `| 7 | L0 Routes Discovered | **${m.l0RoutesCount}** | Auto-wired into \`navigateToRoute\` + dynamic post-login router sync |`,
    `| 8 | L1 Element Plus UI Views | **${m.l1CoveredViewsCount}** (\`${m.l1SafeUiWidgetsCount}\` widgets) | \`elementPlusAdapter\`: **${m.usesElementPlusAdapter ? "enabled" : "not enabled"}** |`,
    `| 9 | L2 Domain Read/UI Capabilities | **${m.l2BoundToolsCount}** bound / **${m.l2UnboundCandidatesCount}** safe / **${m.uncertainCandidatesCount}** uncertain | Safe L2 auto-discoverable via \`spotlight()\` virtual catalog |`,
    `| 10 | GATED High-Risk Candidates | **${m.gatedCandidatesCount}** fns / **${m.gatedTemplateButtonsCount}** danger-submit btns | Default-denied until explicitly exposed with \`confirm: true\` |`,
    `| 11 | L3 Heavy Engine Modules & Bundle | **${m.l3EngineModulesCount}** L3 files (\`${m.readyBarriersCount}\` \`useSpotlightReady\`) | Spotlight chunks: raw **${formatBytes(m.spotlightBundleRawBytes)}**, gzip **${formatBytes(m.spotlightBundleGzipBytes)}** |`,
    "",
  ];

  if (g) {
    lines.push(
      `## 2. Git Baseline Diff Breakdown (vs \`${g.baseRef}\`)`,
      "",
      "| Source Category | Files Modified | Lines Added | Lines Deleted | Files |",
      "| --------------- | -------------- | ----------- | ------------- | ----- |",
      `| Business Source (\`src/**\`) | **${g.modifiedBusinessFilesCount}** | +${g.businessLinesAdded} | -${g.businessLinesDeleted} | ${g.modifiedBusinessFiles.length ? g.modifiedBusinessFiles.map((f) => `\`${f}\``).join(", ") : "none"} |`,
      `| Entry Bootstrap (\`main.*\`, \`App.vue\`) | **${g.entryFilesModified.length}** | +${g.entryLinesAdded} | — | ${g.entryFilesModified.length ? g.entryFilesModified.map((f) => `\`${f}\``).join(", ") : "none"} |`,
      `| Handwritten Config (\`spotlight.config.*\`) | **${g.handwrittenConfigFiles.length}** | +${g.handwrittenConfigLinesAdded} | — | ${g.handwrittenConfigFiles.length ? g.handwrittenConfigFiles.map((f) => `\`${f}\``).join(", ") : "none"} |`,
      `| Auto-Generated Bindings (\`spotlight.generated.*\`) | **${g.generatedFiles.length}** | +${g.generatedCodeLinesAdded} | — | ${g.generatedFiles.length ? g.generatedFiles.map((f) => `\`${f}\``).join(", ") : "none"} |`,
      "",
    );
  }

  if (report.scan.l3Modules.length > 0) {
    lines.push("## 3. L3 Heavy Canvas / GIS / BIM / 3D Modules", "");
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
    lines.push("## 4. Top Unbound L2 Read / Query Candidates (Run `npx spotlight generate`)", "");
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
    lines.push("## 5. GATED Mutating Candidates (Default-Denied; Require `confirm: true` if Exposed)", "");
    for (const cand of gatedSample) {
      lines.push(
        `- \`${cand.name}\` in \`${cand.file}\` (\`${cand.sourceKind}\`, bound: **${cand.alreadyBound ? "yes" : "no (blocked)"}**)`,
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

export interface SpotlightBindingOverride {
  description?: string;
  enabled?: boolean;
  /** Promote a GATED action only when explicitly authorized with `confirm: true`. */
  confirm?: boolean;
}

export interface GenerateProjectBindingsOptions {
  projectRoot: string;
  /** Output file path relative to `projectRoot` (defaults to `"spotlight.generated.ts"`). */
  outFile?: string;
  /** Case-insensitive path/symbol substrings to exclude (merged with default auth/payment/internal exclusions). */
  exclude?: string[];
  /** Optional semantic overrides or explicit GATED promotions (`confirm: true`). */
  overrides?: Record<string, SpotlightBindingOverride>;
  /** Runtime package import specifier (defaults to `"@inupedia/spotlight"`). */
  runtimeImport?: string;
  /** Emit lazy dynamic `await import(...)` inside handlers so host code-splitting is preserved (default: `true`). */
  lazyImports?: boolean;
}

export interface GenerateProjectBindingsResult {
  code: string;
  generatedTools: string[];
  skippedExcluded: string[];
  skippedUncertain: string[];
  blockedGated: string[];
}

export interface VirtualAutoCatalogEntry {
  descriptor: {
    name: string;
    version: string;
    description: string;
    tier: "query" | "navigate" | "mutate";
    sideEffect: "none" | "ui" | "external";
    replayPolicy: "safe" | "never";
    riskLevel: "low" | "high";
    requiresConfirmation?: boolean;
    deferLoading: boolean;
    inputSchema: {
      type: "object";
      properties: Record<string, Record<string, unknown>>;
      required?: string[];
      additionalProperties: boolean;
    };
  };
  moduleAbsPath: string;
  sourceKind: ScannedCandidateAction["sourceKind"];
  exportName: string;
  storeExportName?: string;
  paramNames: string[];
  passRawObject: boolean;
}

const DEFAULT_GENERATE_EXCLUDES = [
  "auth",
  "login",
  "logout",
  "token",
  "password",
  "secret",
  "payment",
  "internal",
];

function mapScannedParamType(
  rawType: string,
): "string" | "number" | "boolean" | "array" | "object" {
  if (rawType === "string" || rawType.includes('"')) return "string";
  if (rawType === "number") return "number";
  if (rawType === "boolean") return "boolean";
  if (rawType === "array") return "array";
  return "object";
}

function toImportSpecifier(fromDir: string, targetFileAbs: string): string {
  let rel = toPosixPath(relative(fromDir, targetFileAbs));
  rel = rel.replace(/\.[cm]?[jt]sx?$/iu, "");
  if (!rel.startsWith(".")) rel = `./${rel}`;
  return rel;
}

function buildInputSchemaFromScannedParams(params: ScannedFunctionParam[]): {
  schema: VirtualAutoCatalogEntry["descriptor"]["inputSchema"];
  validParams: ScannedFunctionParam[];
  passRawObject: boolean;
} {
  if (
    params.length === 1 &&
    params[0] &&
    mapScannedParamType(params[0].type) === "object"
  ) {
    return {
      schema: {
        type: "object",
        properties: {},
        additionalProperties: true,
      },
      validParams: [],
      passRawObject: true,
    };
  }
  const validParams = params.filter(
    (p) => Boolean(p.name) && mapScannedParamType(p.type) !== "object",
  );
  const properties: Record<string, Record<string, unknown>> = {};
  const required: string[] = [];
  for (const p of validParams) {
    properties[p.name] = { type: mapScannedParamType(p.type) };
    if (p.required) required.push(p.name);
  }
  return {
    schema: {
      type: "object",
      properties,
      ...(required.length > 0 ? { required } : {}),
      additionalProperties: false,
    },
    validParams,
    passRawObject: false,
  };
}

/**
 * Discovers safe L2 store/service capabilities in memory for Vite `virtual:spotlight/catalog`
 * with zero generated files on disk and lazy dynamic `import()` execution.
 */
export function discoverVirtualAutoCatalog(options: {
  projectRoot: string;
  exclude?: string[];
  overrides?: Record<string, SpotlightBindingOverride>;
}): {
  entries: VirtualAutoCatalogEntry[];
  skippedExcluded: string[];
  skippedUncertain: string[];
  blockedGated: string[];
} {
  const projectRoot = resolve(options.projectRoot);
  const excludePatterns = [
    ...DEFAULT_GENERATE_EXCLUDES,
    ...(options.exclude ?? []),
  ]
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const overrides = options.overrides ?? {};
  const scan = scanProjectCapabilities({ projectRoot });

  const entries: VirtualAutoCatalogEntry[] = [];
  const skippedExcluded: string[] = [];
  const skippedUncertain: string[] = [];
  const blockedGated: string[] = [];
  const usedToolNames = new Set<string>();
  let aliasCounter = 0;

  for (const cand of scan.candidates) {
    if (cand.file.endsWith(".vue")) continue;
    const baseKey =
      cand.sourceKind === "store" && cand.storeExportName
        ? `${cand.storeExportName.replace(/^use/u, "").replace(/Store$/u, "").replace(/^[A-Z]/u, (c) => c.toLowerCase())}_${cand.name}`
        : cand.name;
    const override = overrides[baseKey] ?? overrides[cand.name];

    if (override?.enabled === false) {
      skippedExcluded.push(baseKey);
      continue;
    }

    const haystack = `${cand.file}::${cand.name}`.toLowerCase();
    const isExcluded =
      override?.enabled !== true &&
      excludePatterns.some((pat) => haystack.includes(pat));
    if (isExcluded) {
      skippedExcluded.push(baseKey);
      continue;
    }

    if (cand.classification === "GATED" && override?.confirm !== true) {
      blockedGated.push(`${cand.name} (${cand.file})`);
      continue;
    }

    if (cand.classification === "UNCERTAIN" && override?.enabled !== true) {
      skippedUncertain.push(`${cand.name} (${cand.file})`);
      continue;
    }

    if (cand.sourceKind === "store" && !cand.storeExportName) {
      continue;
    }

    let toolName = baseKey;
    if (usedToolNames.has(toolName)) {
      aliasCounter += 1;
      toolName = `${baseKey}_${aliasCounter}`;
    }
    usedToolNames.add(toolName);

    const confirm = override?.confirm === true;
    const tier: "query" | "navigate" | "mutate" = confirm
      ? "mutate"
      : cand.recommendedTier === "navigate"
        ? "navigate"
        : "query";
    const desc =
      override?.description?.trim() ||
      cand.description?.trim() ||
      `调用 ${cand.file} 中的 ${cand.name}`;
    const { schema, passRawObject } = buildInputSchemaFromScannedParams(
      cand.params,
    );

    entries.push({
      descriptor: {
        name: toolName,
        version: "1.0.0",
        description: desc,
        tier,
        sideEffect: confirm ? "external" : tier === "navigate" ? "ui" : "none",
        replayPolicy: confirm ? "never" : "safe",
        riskLevel: confirm ? "high" : "low",
        ...(confirm ? { requiresConfirmation: true } : {}),
        deferLoading: true,
        inputSchema: schema,
      },
      moduleAbsPath: join(projectRoot, cand.file),
      sourceKind: cand.sourceKind,
      exportName: cand.name,
      ...(cand.storeExportName ? { storeExportName: cand.storeExportName } : {}),
      paramNames: cand.params.map((p) => p.name),
      passRawObject,
    });
  }

  return {
    entries,
    skippedExcluded,
    skippedUncertain,
    blockedGated,
  };
}

/**
 * Automatically generates zero-business-diff `defineSpotlightBindings` TypeScript code
 * for discovered safe `L2` service/composable/Pinia read & UI actions.
 *
 * - Uses lazy dynamic `await import(...)` by default so host route/engine lazy-loading is preserved.
 * - `GATED` mutating candidates are strictly blocked by default (unless explicitly enabled
 *   with `confirm: true` in `overrides`).
 * - `UNCERTAIN` candidates (ambiguous names or non-query `POST` calls) are held for review unless
 *   explicitly enabled in `overrides`.
 * - Sensitive modules (`auth`, `login`, `token`, `payment`, `internal`, plus `options.exclude`)
 *   are excluded automatically.
 */
export function generateProjectBindings(
  options: GenerateProjectBindingsOptions,
): GenerateProjectBindingsResult {
  const projectRoot = resolve(options.projectRoot);
  const outAbs = resolve(projectRoot, options.outFile ?? "spotlight.generated.ts");
  const outDir = dirname(outAbs);
  const runtimeImport = options.runtimeImport ?? "@inupedia/spotlight";
  const useLazy = options.lazyImports ?? true;

  const catalog = discoverVirtualAutoCatalog({
    projectRoot,
    exclude: options.exclude,
    overrides: options.overrides,
  });

  const importMap = new Map<string, Set<string>>();
  const bindingEntries: string[] = [];
  let aliasCounter = 0;

  for (const entry of catalog.entries) {
    const importSpec = toImportSpecifier(outDir, entry.moduleAbsPath);
    const props = entry.descriptor.inputSchema.properties;
    const reqSet = new Set(entry.descriptor.inputSchema.required ?? []);
    const propKeys = Object.keys(props);
    const paramsBlock =
      propKeys.length > 0
        ? `\n    params: {\n${propKeys
            .map(
              (k) =>
                `      ${JSON.stringify(k)}: { type: ${JSON.stringify(props[k]?.type ?? "string")}, required: ${reqSet.has(k)} },`,
            )
            .join("\n")}\n    },`
        : "";
    const confirmLine =
      entry.descriptor.requiresConfirmation === true
        ? `\n    confirm: true,`
        : "";
    const callArgs = entry.passRawObject
      ? `(input as Record<string, any>)`
      : entry.paramNames
          .map((name) => `(input as Record<string, any>)?.[${JSON.stringify(name)}]`)
          .join(", ");

    if (useLazy) {
      const targetCall =
        entry.sourceKind === "store" && entry.storeExportName
          ? `mod.${entry.storeExportName}().${entry.exportName}(${callArgs})`
          : `mod.${entry.exportName}(${callArgs})`;
      bindingEntries.push(
        `  ${JSON.stringify(entry.descriptor.name)}: {\n    description: ${JSON.stringify(entry.descriptor.description)},${paramsBlock}${confirmLine}\n    handler: async (input: Record<string, unknown>) => {\n      const mod = await import(${JSON.stringify(importSpec)});\n      return ${targetCall};\n    },\n  },`,
      );
    } else if (entry.sourceKind === "store" && entry.storeExportName) {
      let symbols = importMap.get(importSpec);
      if (!symbols) {
        symbols = new Set();
        importMap.set(importSpec, symbols);
      }
      symbols.add(entry.storeExportName);
      bindingEntries.push(
        `  ${JSON.stringify(entry.descriptor.name)}: {\n    description: ${JSON.stringify(entry.descriptor.description)},${paramsBlock}${confirmLine}\n    handler: (input: Record<string, unknown>) => ${entry.storeExportName}().${entry.exportName}(${callArgs}),\n  },`,
      );
    } else {
      aliasCounter += 1;
      const localAlias = `__sp_${entry.exportName}_${aliasCounter}`;
      let symbols = importMap.get(importSpec);
      if (!symbols) {
        symbols = new Set();
        importMap.set(importSpec, symbols);
      }
      symbols.add(`${entry.exportName} as ${localAlias}`);
      bindingEntries.push(
        `  ${JSON.stringify(entry.descriptor.name)}: {\n    description: ${JSON.stringify(entry.descriptor.description)},${paramsBlock}${confirmLine}\n    handler: ${localAlias},\n  },`,
      );
    }
  }

  const importLines: string[] = [
    `// AUTO-GENERATED BY \`spotlight generate\` — DO NOT EDIT DIRECTLY.`,
    `// Prefer Vite \`spotlight()\` virtual catalog (` + "`virtual:spotlight/catalog`" + `) for zero-file HMR.`,
    `// Place custom descriptions, exclusions, and \`confirm: true\` write promotions in \`spotlight.config.ts\`.`,
    `import { defineSpotlightBindings } from ${JSON.stringify(runtimeImport)};`,
  ];

  for (const [spec, symbols] of [...importMap.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    importLines.push(
      `import { ${[...symbols].sort().join(", ")} } from ${JSON.stringify(spec)};`,
    );
  }

  if (catalog.skippedUncertain.length > 0) {
    importLines.push(
      "",
      `// UNCERTAIN candidates held for human review (${catalog.skippedUncertain.length}):`,
      ...catalog.skippedUncertain.slice(0, 15).map((u) => `//   - ${u}`),
    );
  }

  if (catalog.blockedGated.length > 0) {
    importLines.push(
      "",
      `// GATED mutations blocked by default (${catalog.blockedGated.length}):`,
      ...catalog.blockedGated.slice(0, 20).map((g) => `//   - ${g}`),
    );
  }

  const code = [
    ...importLines,
    "",
    "export default defineSpotlightBindings({",
    ...bindingEntries,
    "});",
    "",
  ].join("\n");

  return {
    code,
    generatedTools: catalog.entries.map((e) => e.descriptor.name),
    skippedExcluded: catalog.skippedExcluded,
    skippedUncertain: catalog.skippedUncertain,
    blockedGated: catalog.blockedGated,
  };
}

export interface VerifyProjectIntegrationOptions
  extends GenerateIntegrationCostReportOptions {
  /** Maximum allowed modified business source files (e.g. `0` for strict zero-business-diff). */
  maxModifiedBusinessFiles?: number;
}

export interface VerifyProjectIntegrationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  report: SpotlightIntegrationCostReport;
}

export function verifyProjectIntegration(
  options: VerifyProjectIntegrationOptions,
): VerifyProjectIntegrationResult {
  const report = generateIntegrationCostReport(options);
  const errors: string[] = [];
  const warnings: string[] = [];

  if (report.metrics.unconfirmedMutateToolsCount > 0) {
    errors.push(
      `Found ${report.metrics.unconfirmedMutateToolsCount} mutate/high-risk tool(s) missing requiresConfirmation: ${report.metrics.unconfirmedMutateTools.join(", ")}`,
    );
  }

  if (
    options.maxModifiedBusinessFiles !== undefined &&
    report.metrics.modifiedBusinessFilesCount > options.maxModifiedBusinessFiles
  ) {
    errors.push(
      `Modified business source files (${report.metrics.modifiedBusinessFilesCount}) exceeded budget (${options.maxModifiedBusinessFiles}): ${report.metrics.modifiedBusinessFiles.join(", ")}`,
    );
  }

  if (
    report.metrics.l3EngineModulesCount > 0 &&
    report.metrics.readyBarriersCount === 0
  ) {
    warnings.push(
      `Detected ${report.metrics.l3EngineModulesCount} L3 GIS/3D module(s) without a useSpotlightReady / registerReadyBarrier readiness gate.`,
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    report,
  };
}
