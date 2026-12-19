import { parse } from "@babel/parser";
import * as t from "@babel/types";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SpotlightDiagnosticV1 } from "@inupedia/spotlight-protocol";
import type {
  ScannedCandidateAction,
  ScannedFunctionParam,
  ScannedRouteCapability,
} from "./projectScanner.js";

const SENSITIVE_NAME_REGEX =
  /^(get|read|load|fetch|resolve|parse|extract)(Env|RuntimeEnv|AppEnv|ConfigEnv|Token|AccessToken|RefreshToken|AuthToken|Secret|ApiKey|Credential|Password|Cookie|SessionKey|PrivateKey)/i;

const SENSITIVE_PATH_REGEX =
  /(^|\/)(env|dotenv|secrets?|credentials?|authToken|tokenStore)(\.|\/|$)/i;

const SENSITIVE_STORAGE_KEY_REGEX =
  /token|secret|password|auth|credential|api[-_]?key|session/i;

export interface SensitiveCheckResult {
  sensitive: boolean;
  signals: string[];
  diagnostic?: SpotlightDiagnosticV1;
}

/**
 * Enforced across ALL discovery modes (`reviewed`, `inferred`, `explicit`).
 * Prevents environment/credential/secret readers like `getEnv()` from ever entering
 * the auto-discovered runtime catalog.
 */
export function detectSensitiveCandidate(
  fnName: string,
  relPath: string,
  fnNode?: t.Function | null,
): SensitiveCheckResult {
  const signals = new Set<string>();

  if (SENSITIVE_NAME_REGEX.test(fnName)) {
    signals.add("sensitive:name");
  }
  if (SENSITIVE_PATH_REGEX.test(relPath)) {
    signals.add("sensitive:path");
  }

  if (fnNode?.body) {
    const visit = (node: t.Node | null | undefined) => {
      if (!node) return;
      if (t.isMemberExpression(node)) {
        // Detect process.env / import.meta.env
        if (
          t.isIdentifier(node.object, { name: "process" }) &&
          t.isIdentifier(node.property, { name: "env" })
        ) {
          signals.add("env:process.env");
        }
        if (
          t.isMetaProperty(node.object) &&
          node.object.meta.name === "import" &&
          node.object.property.name === "meta" &&
          t.isIdentifier(node.property, { name: "env" })
        ) {
          signals.add("env:import.meta.env");
        }
      } else if (t.isCallExpression(node) && t.isMemberExpression(node.callee)) {
        const objName = t.isIdentifier(node.callee.object)
          ? node.callee.object.name
          : "";
        const propName = t.isIdentifier(node.callee.property)
          ? node.callee.property.name
          : "";
        if (
          (objName === "localStorage" || objName === "sessionStorage") &&
          propName === "getItem"
        ) {
          const arg0 = node.arguments[0];
          if (
            t.isStringLiteral(arg0) &&
            SENSITIVE_STORAGE_KEY_REGEX.test(arg0.value)
          ) {
            signals.add(`secret:storage(${arg0.value})`);
          }
        }
      }
      for (const key of t.VISITOR_KEYS[node.type] ?? []) {
        const child = (node as unknown as Record<string, unknown>)[key];
        if (Array.isArray(child)) {
          for (const item of child) {
            if (item && typeof item === "object" && "type" in item) {
              visit(item as t.Node);
            }
          }
        } else if (child && typeof child === "object" && "type" in child) {
          visit(child as t.Node);
        }
      }
    };
    visit(fnNode.body);
  }

  if (signals.size === 0) {
    return { sensitive: false, signals: [] };
  }

  const list = [...signals];
  return {
    sensitive: true,
    signals: list,
    diagnostic: {
      code: "SENSITIVE_CANDIDATE_EXCLUDED",
      severity: "warn",
      source: `${relPath}#${fnName}`,
      reason: `Candidate "${fnName}" accesses sensitive environment/credential state (${list.join(", ")}) and is excluded from auto-discovery.`,
      remedy:
        "Keep environment and credential access internal. If a safe sanitized view is needed, write an explicit reviewed binding in spotlight.config.ts.",
    },
  };
}

function extractParamsSimple(fn: t.Function): ScannedFunctionParam[] {
  return fn.params
    .map((param, idx): ScannedFunctionParam | null => {
      if (t.isIdentifier(param)) {
        return {
          name: param.name,
          type: "unknown",
          required: !param.optional,
        };
      }
      if (t.isAssignmentPattern(param) && t.isIdentifier(param.left)) {
        return {
          name: param.left.name,
          type: "unknown",
          required: false,
        };
      }
      if (t.isObjectPattern(param)) {
        return {
          name: `arg${idx}`,
          type: "object",
          required: true,
        };
      }
      return null;
    })
    .filter((p): p is ScannedFunctionParam => Boolean(p));
}

export interface MultiFrameworkScanResult {
  candidates: ScannedCandidateAction[];
  routes: ScannedRouteCapability[];
  diagnostics: SpotlightDiagnosticV1[];
}

/**
 * Discovers provenance-tracked candidates from React Router, Redux Toolkit,
 * Zustand, and OpenAPI specs. Unreviewed candidates are surfaced in `scan`
 * and never auto-exposed in `discovery: "reviewed"` mode.
 */
export function scanMultiFrameworkSource(
  relPath: string,
  code: string,
): MultiFrameworkScanResult {
  const candidates: ScannedCandidateAction[] = [];
  const routes: ScannedRouteCapability[] = [];
  const diagnostics: SpotlightDiagnosticV1[] = [];

  if (
    !code.includes("createSlice") &&
    !code.includes("createAsyncThunk") &&
    !code.includes("zustand") &&
    !code.includes("createBrowserRouter") &&
    !code.includes("createHashRouter") &&
    !code.includes("<Route")
  ) {
    return { candidates, routes, diagnostics };
  }

  let ast: t.File;
  try {
    ast = parse(code, {
      sourceType: "module",
      plugins: ["typescript", "jsx"],
      errorRecovery: true,
    });
  } catch {
    return { candidates, routes, diagnostics };
  }

  const walk = (node: t.Node | null | undefined) => {
    if (!node) return;

    // 1. React Router JSX <Route path="/tickets" />
    if (
      t.isJSXOpeningElement(node) &&
      t.isJSXIdentifier(node.name, { name: "Route" })
    ) {
      let pathVal: string | undefined;
      for (const attr of node.attributes) {
        if (
          t.isJSXAttribute(attr) &&
          t.isJSXIdentifier(attr.name, { name: "path" }) &&
          t.isStringLiteral(attr.value)
        ) {
          pathVal = attr.value.value;
        }
      }
      if (pathVal) {
        routes.push({ path: pathVal, file: relPath });
      }
    }

    // 2. React Router createBrowserRouter / createHashRouter([{ path: ... }])
    if (
      t.isCallExpression(node) &&
      t.isIdentifier(node.callee) &&
      (node.callee.name === "createBrowserRouter" ||
        node.callee.name === "createHashRouter") &&
      t.isArrayExpression(node.arguments[0])
    ) {
      const collectRouteObjects = (arr: t.ArrayExpression, prefix = "") => {
        for (const elem of arr.elements) {
          if (!t.isObjectExpression(elem)) continue;
          let routePath = "";
          let children: t.ArrayExpression | null = null;
          for (const prop of elem.properties) {
            if (!t.isObjectProperty(prop) || !t.isIdentifier(prop.key)) continue;
            if (prop.key.name === "path" && t.isStringLiteral(prop.value)) {
              routePath = prop.value.value;
            } else if (
              prop.key.name === "children" &&
              t.isArrayExpression(prop.value)
            ) {
              children = prop.value;
            }
          }
          const full = routePath
            ? routePath.startsWith("/")
              ? routePath
              : `${prefix.replace(/\/$/u, "")}/${routePath}`
            : prefix;
          if (routePath) {
            routes.push({ path: full, file: relPath });
          }
          if (children) collectRouteObjects(children, full);
        }
      };
      collectRouteObjects(node.arguments[0]);
    }

    // 3. Redux Toolkit createSlice({ name, reducers: { ... } })
    if (
      t.isCallExpression(node) &&
      t.isIdentifier(node.callee, { name: "createSlice" }) &&
      t.isObjectExpression(node.arguments[0])
    ) {
      const obj = node.arguments[0];
      let sliceName = "slice";
      let reducersObj: t.ObjectExpression | null = null;
      for (const prop of obj.properties) {
        if (!t.isObjectProperty(prop) || !t.isIdentifier(prop.key)) continue;
        if (prop.key.name === "name" && t.isStringLiteral(prop.value)) {
          sliceName = prop.value.value;
        } else if (
          prop.key.name === "reducers" &&
          t.isObjectExpression(prop.value)
        ) {
          reducersObj = prop.value;
        }
      }
      if (reducersObj) {
        for (const rProp of reducersObj.properties) {
          let actionName: string | null = null;
          let fnNode: t.Function | null = null;
          if (t.isObjectMethod(rProp) && t.isIdentifier(rProp.key)) {
            actionName = rProp.key.name;
            fnNode = rProp;
          } else if (
            t.isObjectProperty(rProp) &&
            t.isIdentifier(rProp.key) &&
            (t.isArrowFunctionExpression(rProp.value) ||
              t.isFunctionExpression(rProp.value))
          ) {
            actionName = rProp.key.name;
            fnNode = rProp.value;
          }
          if (!actionName) continue;
          const sens = detectSensitiveCandidate(actionName, relPath, fnNode);
          if (sens.sensitive) {
            if (sens.diagnostic) diagnostics.push(sens.diagnostic);
            continue;
          }
          const isMutation =
            /^(delete|remove|submit|create|update|approve|reject|save|reset)/i.test(
              actionName,
            );
          candidates.push({
            name: `${sliceName}_${actionName}`,
            file: relPath,
            sourceKind: "store",
            storeExportName: sliceName,
            classification: isMutation ? "GATED" : "UNCERTAIN",
            riskCategory: isMutation ? "explicit_write" : "uncertain",
            sideEffectSignals: ["redux:reducer"],
            recommendedTier: isMutation ? "mutate" : "navigate",
            requiresConfirmation: isMutation,
            description: `Redux slice "${sliceName}" action ${actionName}`,
            params: fnNode ? extractParamsSimple(fnNode).slice(1) : [],
            alreadyBound: false,
          });
        }
      }
    }

    // 4. Zustand create((set, get) => ({ action: (...) => ... }))
    if (
      t.isVariableDeclarator(node) &&
      t.isIdentifier(node.id) &&
      t.isCallExpression(node.init)
    ) {
      const storeHookName = node.id.name;
      // Handle both create((set) => ({...})) and create<State>()((set) => ({...}))
      const innerCall = t.isCallExpression(node.init.callee)
        ? node.init.callee
        : node.init;
      const isCreate =
        t.isIdentifier(innerCall.callee, { name: "create" }) ||
        t.isIdentifier(innerCall.callee, { name: "createStore" });
      const creatorArg = node.init.arguments[0];
      if (
        isCreate &&
        code.includes("zustand") &&
        (t.isArrowFunctionExpression(creatorArg) ||
          t.isFunctionExpression(creatorArg))
      ) {
        let returnedObj: t.ObjectExpression | null = null;
        if (t.isObjectExpression(creatorArg.body)) {
          returnedObj = creatorArg.body;
        } else if (t.isBlockStatement(creatorArg.body)) {
          const ret = creatorArg.body.body.find((s) =>
            t.isReturnStatement(s),
          ) as t.ReturnStatement | undefined;
          if (ret && t.isObjectExpression(ret.argument)) {
            returnedObj = ret.argument;
          }
        }
        if (returnedObj) {
          for (const prop of returnedObj.properties) {
            let fnName: string | null = null;
            let fnNode: t.Function | null = null;
            if (t.isObjectMethod(prop) && t.isIdentifier(prop.key)) {
              fnName = prop.key.name;
              fnNode = prop;
            } else if (
              t.isObjectProperty(prop) &&
              t.isIdentifier(prop.key) &&
              (t.isArrowFunctionExpression(prop.value) ||
                t.isFunctionExpression(prop.value))
            ) {
              fnName = prop.key.name;
              fnNode = prop.value;
            }
            if (!fnName || !fnNode) continue;
            const sens = detectSensitiveCandidate(fnName, relPath, fnNode);
            if (sens.sensitive) {
              if (sens.diagnostic) diagnostics.push(sens.diagnostic);
              continue;
            }
            const isMutation =
              /^(delete|remove|submit|create|update|approve|reject|save|reset)/i.test(
                fnName,
              );
            const isReadOnly = /^(get|list|find|search|filter|select|open|close)/i.test(
              fnName,
            );
            candidates.push({
              name: fnName,
              file: relPath,
              sourceKind: "store",
              storeExportName: storeHookName,
              classification: isMutation
                ? "GATED"
                : isReadOnly
                  ? "L2"
                  : "UNCERTAIN",
              riskCategory: isMutation
                ? "explicit_write"
                : isReadOnly
                  ? "safe_readonly"
                  : "uncertain",
              sideEffectSignals: ["zustand:action"],
              recommendedTier: isMutation
                ? "mutate"
                : isReadOnly
                  ? "context"
                  : "navigate",
              requiresConfirmation: isMutation,
              description: `Zustand store "${storeHookName}" action ${fnName}`,
              params: extractParamsSimple(fnNode),
              alreadyBound: false,
            });
          }
        }
      }
    }

    for (const key of t.VISITOR_KEYS[node.type] ?? []) {
      const child = (node as unknown as Record<string, unknown>)[key];
      if (Array.isArray(child)) {
        for (const item of child) {
          if (item && typeof item === "object" && "type" in item) {
            walk(item as t.Node);
          }
        }
      } else if (child && typeof child === "object" && "type" in child) {
        walk(child as t.Node);
      }
    }
  };

  walk(ast.program);
  return { candidates, routes, diagnostics };
}

/**
 * Scans optional OpenAPI JSON specs at project root (`openapi.json`, `swagger.json`, `docs/openapi.json`)
 * and emits provenance-tracked candidates without assuming HTTP method implies business safety.
 */
export function scanOpenApiCandidates(
  projectRoot: string,
): { candidates: ScannedCandidateAction[]; diagnostics: SpotlightDiagnosticV1[] } {
  const candidates: ScannedCandidateAction[] = [];
  const diagnostics: SpotlightDiagnosticV1[] = [];
  const specLocations = [
    "openapi.json",
    "swagger.json",
    "docs/openapi.json",
    "api/openapi.json",
  ];

  for (const rel of specLocations) {
    const abs = join(projectRoot, rel);
    if (!existsSync(abs)) continue;
    try {
      const spec = JSON.parse(readFileSync(abs, "utf8")) as {
        paths?: Record<string, Record<string, any>>;
      };
      if (!spec.paths || typeof spec.paths !== "object") continue;
      for (const [apiPath, methods] of Object.entries(spec.paths)) {
        if (!methods || typeof methods !== "object") continue;
        for (const [method, op] of Object.entries(methods)) {
          const upper = method.toUpperCase();
          if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(upper)) continue;
          const opId =
            typeof op?.operationId === "string" && op.operationId.trim()
              ? op.operationId.trim()
              : `${upper.toLowerCase()}_${apiPath.replace(/[^a-zA-Z0-9]+/gu, "_").replace(/^_|_$/gu, "")}`;
          const sens = detectSensitiveCandidate(opId, `${rel}:${apiPath}`);
          if (sens.sensitive) {
            if (sens.diagnostic) diagnostics.push(sens.diagnostic);
            continue;
          }
          const isWrite = upper === "DELETE" || upper === "PUT" || upper === "PATCH";
          // Never assume POST or GET alone guarantees business safety -> surface as UNCERTAIN or GATED for review
          candidates.push({
            name: opId,
            file: rel,
            sourceKind: "service",
            classification: isWrite ? "GATED" : "UNCERTAIN",
            riskCategory: isWrite ? "explicit_write" : "uncertain",
            sideEffectSignals: [`openapi:${upper}:${apiPath}`],
            recommendedTier: isWrite ? "mutate" : "context",
            requiresConfirmation: isWrite,
            description:
              (typeof op?.summary === "string" && op.summary.trim()) ||
              `${upper} ${apiPath}`,
            params: Array.isArray(op?.parameters)
              ? op.parameters
                  .filter((p: any) => typeof p?.name === "string")
                  .map((p: any) => ({
                    name: String(p.name),
                    type: String(p?.schema?.type ?? "string"),
                    required: Boolean(p?.required),
                  }))
              : [],
            alreadyBound: false,
          });
        }
      }
    } catch {
      diagnostics.push({
        code: "OPENAPI_PARSE_FAILED",
        severity: "warn",
        source: rel,
        reason: `Failed to parse OpenAPI JSON file "${rel}".`,
        remedy: "Fix JSON syntax or exclude the malformed OpenAPI file.",
      });
    }
  }
  return { candidates, diagnostics };
}
