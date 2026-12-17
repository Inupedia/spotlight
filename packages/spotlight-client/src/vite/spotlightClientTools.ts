import { parse } from "@babel/parser";
import traverseImport, { type NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import MagicString from "magic-string";
import type { Plugin } from "vite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

export interface SpotlightClientToolsOptions {
  include?: string | RegExp;
  projectId?: string;
  frontendBuildId?: string;
  manifestFileName?: string;
  /** Optional path alias map (defaults to resolving `@/` to nearest `src/`). */
  aliases?: Record<string, string>;
}

type JsonSchema = Record<string, unknown>;

const traverseAst = ((
  traverseImport as unknown as { default?: typeof traverseImport }
).default ?? traverseImport) as typeof traverseImport;

interface ModuleTypeIndex {
  filePath: string;
  aliases: Map<string, t.TSType>;
  interfaces: Map<string, t.TSInterfaceDeclaration>;
  constArrays: Map<string, t.ArrayExpression>;
  imports: Map<string, { source: string; imported: string }>;
  reExports: Map<string, { source: string; imported: string }>;
  starExports: string[];
}

interface TypeResolutionContext {
  currentFile: string;
  moduleCache: Map<string, ModuleTypeIndex>;
  visiting: Set<string>;
  aliasMap?: Record<string, string>;
}

function findNearestSrcDir(fromFile: string): string | null {
  let dir = dirname(fromFile);
  for (let depth = 0; depth < 12; depth += 1) {
    const candidate = resolve(dir, "src");
    if (existsSync(candidate) && statSync(candidate).isDirectory()) {
      return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function resolveImportFilePath(
  fromFile: string,
  specifier: string,
  aliasMap?: Record<string, string>,
): string | null {
  let basePath: string | null = null;
  if (specifier.startsWith(".") || specifier.startsWith("/")) {
    basePath = specifier.startsWith("/")
      ? specifier
      : resolve(dirname(fromFile), specifier);
  } else if (aliasMap) {
    for (const [prefix, target] of Object.entries(aliasMap)) {
      if (specifier.startsWith(prefix)) {
        basePath = resolve(target, specifier.slice(prefix.length));
        break;
      }
    }
  }
  if (!basePath && specifier.startsWith("@/")) {
    const srcDir = findNearestSrcDir(fromFile);
    if (srcDir) {
      basePath = resolve(srcDir, specifier.slice(2));
    }
  }
  if (!basePath) return null;

  const stripped = basePath.replace(/\.(?:mjs|cjs|jsx|js)$/u, "");
  const candidates = [
    basePath,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.mts`,
    `${stripped}.d.ts`,
    resolve(stripped, "index.ts"),
    resolve(stripped, "index.tsx"),
    resolve(stripped, "index.d.ts"),
  ];
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore invalid path
    }
  }
  return null;
}

function unwrapConstArrayExpression(
  node: t.Expression | null | undefined,
): t.ArrayExpression | null {
  if (!node) return null;
  if (t.isArrayExpression(node)) return node;
  if (t.isTSAsExpression(node) || t.isTSSatisfiesExpression(node)) {
    return unwrapConstArrayExpression(node.expression);
  }
  return null;
}

function indexProgramTypes(
  ast: t.File,
  filePath: string,
): ModuleTypeIndex {
  const aliases = new Map<string, t.TSType>();
  const interfaces = new Map<string, t.TSInterfaceDeclaration>();
  const constArrays = new Map<string, t.ArrayExpression>();
  const imports = new Map<string, { source: string; imported: string }>();
  const reExports = new Map<string, { source: string; imported: string }>();
  const starExports: string[] = [];

  const indexVariableDeclaration = (decl: t.VariableDeclaration) => {
    for (const declarator of decl.declarations) {
      if (!t.isIdentifier(declarator.id)) continue;
      const arr = unwrapConstArrayExpression(declarator.init);
      if (arr) constArrays.set(declarator.id.name, arr);
    }
  };

  for (const stmt of ast.program.body) {
    if (t.isTSTypeAliasDeclaration(stmt)) {
      aliases.set(stmt.id.name, stmt.typeAnnotation);
    } else if (t.isTSInterfaceDeclaration(stmt)) {
      interfaces.set(stmt.id.name, stmt);
    } else if (t.isVariableDeclaration(stmt)) {
      indexVariableDeclaration(stmt);
    } else if (t.isExportNamedDeclaration(stmt)) {
      if (stmt.declaration) {
        if (t.isTSTypeAliasDeclaration(stmt.declaration)) {
          aliases.set(stmt.declaration.id.name, stmt.declaration.typeAnnotation);
        } else if (t.isTSInterfaceDeclaration(stmt.declaration)) {
          interfaces.set(stmt.declaration.id.name, stmt.declaration);
        } else if (t.isVariableDeclaration(stmt.declaration)) {
          indexVariableDeclaration(stmt.declaration);
        }
      }
      if (stmt.source) {
        for (const spec of stmt.specifiers) {
          if (t.isExportSpecifier(spec)) {
            const exportedName = t.isIdentifier(spec.exported)
              ? spec.exported.name
              : spec.exported.value;
            reExports.set(exportedName, {
              source: stmt.source.value,
              imported: spec.local.name,
            });
          }
        }
      }
    } else if (t.isExportAllDeclaration(stmt)) {
      starExports.push(stmt.source.value);
    } else if (t.isImportDeclaration(stmt)) {
      for (const spec of stmt.specifiers) {
        if (t.isImportSpecifier(spec)) {
          const importedName = t.isIdentifier(spec.imported)
            ? spec.imported.name
            : spec.imported.value;
          imports.set(spec.local.name, {
            source: stmt.source.value,
            imported: importedName,
          });
        }
      }
    }
  }

  return {
    filePath,
    aliases,
    interfaces,
    constArrays,
    imports,
    reExports,
    starExports,
  };
}

function resolveConstArrayValues(
  name: string,
  ctx: TypeResolutionContext,
): Array<string | number | boolean> | null {
  const visitKey = `${ctx.currentFile}#constArray:${name}`;
  if (ctx.visiting.has(visitKey)) return null;
  const mod = ctx.moduleCache.get(ctx.currentFile);
  if (!mod) return null;
  ctx.visiting.add(visitKey);
  try {
    const arr = mod.constArrays.get(name);
    if (arr) {
      const out: Array<string | number | boolean> = [];
      for (const el of arr.elements) {
        if (!el) return null;
        if (t.isStringLiteral(el) || t.isNumericLiteral(el) || t.isBooleanLiteral(el)) {
          out.push(el.value);
        } else if (
          t.isUnaryExpression(el) &&
          el.operator === "-" &&
          t.isNumericLiteral(el.argument)
        ) {
          out.push(-el.argument.value);
        } else if (t.isSpreadElement(el) && t.isIdentifier(el.argument)) {
          const spreadValues = resolveConstArrayValues(el.argument.name, ctx);
          if (!spreadValues) return null;
          out.push(...spreadValues);
        } else {
          return null;
        }
      }
      return out;
    }
    const imported = mod.imports.get(name) ?? mod.reExports.get(name);
    if (imported) {
      const targetFile = resolveImportFilePath(
        ctx.currentFile,
        imported.source,
        ctx.aliasMap,
      );
      if (!targetFile) return null;
      const targetMod = loadModuleTypeIndex(targetFile, ctx);
      if (!targetMod) return null;
      return resolveConstArrayValues(imported.imported, {
        ...ctx,
        currentFile: targetFile,
      });
    }
    return null;
  } finally {
    ctx.visiting.delete(visitKey);
  }
}

function loadModuleTypeIndex(
  filePath: string,
  ctx: TypeResolutionContext,
): ModuleTypeIndex | null {
  const cached = ctx.moduleCache.get(filePath);
  if (cached) return cached;
  try {
    const source = readFileSync(filePath, "utf8");
    const ast = parse(source, {
      sourceType: "module",
      plugins: ["typescript", "jsx"],
      sourceFilename: filePath,
    });
    const indexed = indexProgramTypes(ast, filePath);
    ctx.moduleCache.set(filePath, indexed);
    return indexed;
  } catch {
    return null;
  }
}

function resolveNamedTypeSchema(
  typeName: string,
  ctx: TypeResolutionContext,
): JsonSchema | null {
  const visitKey = `${ctx.currentFile}#${typeName}`;
  if (ctx.visiting.has(visitKey)) {
    throw new Error(`circular TypeScript type reference: ${typeName}`);
  }
  const mod = ctx.moduleCache.get(ctx.currentFile);
  if (!mod) return null;

  ctx.visiting.add(visitKey);
  try {
    const alias = mod.aliases.get(typeName);
    if (alias) {
      return schemaFromType(alias, ctx);
    }
    const iface = mod.interfaces.get(typeName);
    if (iface) {
      return schemaFromInterface(iface, ctx);
    }
    const imported = mod.imports.get(typeName) ?? mod.reExports.get(typeName);
    if (imported) {
      const targetFile = resolveImportFilePath(
        ctx.currentFile,
        imported.source,
        ctx.aliasMap,
      );
      if (!targetFile) return null;
      const targetMod = loadModuleTypeIndex(targetFile, ctx);
      if (!targetMod) return null;
      return resolveNamedTypeSchema(imported.imported, {
        ...ctx,
        currentFile: targetFile,
      });
    }
    for (const starSource of mod.starExports) {
      const targetFile = resolveImportFilePath(
        ctx.currentFile,
        starSource,
        ctx.aliasMap,
      );
      if (!targetFile) continue;
      const targetMod = loadModuleTypeIndex(targetFile, ctx);
      if (!targetMod) continue;
      const resolved = resolveNamedTypeSchema(typeName, {
        ...ctx,
        currentFile: targetFile,
      });
      if (resolved) return resolved;
    }
    return null;
  } finally {
    ctx.visiting.delete(visitKey);
  }
}

function extractStringKeys(node: t.TSType, ctx: TypeResolutionContext): string[] {
  const schema = schemaFromType(node, ctx);
  if (typeof schema.const === "string") return [schema.const];
  if (
    schema.type === "string" &&
    Array.isArray(schema.enum) &&
    schema.enum.every((item): item is string => typeof item === "string")
  ) {
    return schema.enum;
  }
  throw new Error("utility type key parameter must be a string literal or union of string literals");
}

function schemaFromInterface(
  iface: t.TSInterfaceDeclaration,
  ctx: TypeResolutionContext,
): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  const required = new Set<string>();

  for (const ext of iface.extends ?? []) {
    if (!t.isIdentifier(ext.expression)) {
      throw new Error(`unsupported interface extends expression: ${ext.expression.type}`);
    }
    const base = resolveNamedTypeSchema(ext.expression.name, ctx);
    if (!base || base.type !== "object" || typeof base.properties !== "object") {
      throw new Error(`cannot resolve base interface: ${ext.expression.name}`);
    }
    Object.assign(properties, base.properties as Record<string, JsonSchema>);
    if (Array.isArray(base.required)) {
      for (const req of base.required) {
        if (typeof req === "string") required.add(req);
      }
    }
  }

  for (const member of iface.body.body) {
    if (!t.isTSPropertySignature(member) || !member.typeAnnotation) {
      throw new Error("only typed object properties are supported");
    }
    const key = t.isIdentifier(member.key)
      ? member.key.name
      : t.isStringLiteral(member.key)
        ? member.key.value
        : null;
    if (!key) throw new Error("computed property names are unsupported");
    properties[key] = schemaFromType(member.typeAnnotation.typeAnnotation, ctx);
    if (member.optional) required.delete(key);
    else required.add(key);
  }

  return {
    type: "object",
    properties,
    additionalProperties: false,
    ...(required.size ? { required: [...required] } : {}),
  };
}

function literalSchema(node: t.TSLiteralType): JsonSchema {
  const value = node.literal;
  if (t.isStringLiteral(value)) return { type: "string", const: value.value };
  if (t.isNumericLiteral(value)) return { type: "number", const: value.value };
  if (
    t.isUnaryExpression(value) &&
    value.operator === "-" &&
    t.isNumericLiteral(value.argument)
  ) {
    return { type: "number", const: -value.argument.value };
  }
  if (t.isBooleanLiteral(value)) return { type: "boolean", const: value.value };
  throw new Error("unsupported literal type");
}

function schemaFromType(
  node: t.TSType,
  ctx: TypeResolutionContext,
): JsonSchema {
  if (t.isTSParenthesizedType(node)) {
    return schemaFromType(node.typeAnnotation, ctx);
  }
  if (t.isTSIndexedAccessType(node) && t.isTSNumberKeyword(node.indexType)) {
    const unwrapped = t.isTSParenthesizedType(node.objectType)
      ? node.objectType.typeAnnotation
      : node.objectType;
    if (t.isTSTypeQuery(unwrapped) && t.isIdentifier(unwrapped.exprName)) {
      const values = resolveConstArrayValues(unwrapped.exprName.name, ctx);
      if (values && values.length > 0) {
        if (values.every((v): v is string => typeof v === "string")) {
          return { type: "string", enum: values };
        }
        if (values.every((v): v is number => typeof v === "number")) {
          return {
            type: values.every((v) => Number.isInteger(v)) ? "integer" : "number",
            enum: values,
          };
        }
      }
    }
  }
  if (t.isTSStringKeyword(node)) return { type: "string" };
  if (t.isTSNumberKeyword(node)) return { type: "number" };
  if (t.isTSBooleanKeyword(node)) return { type: "boolean" };
  if (
    t.isTSNullKeyword(node) ||
    t.isTSVoidKeyword(node) ||
    t.isTSUndefinedKeyword(node)
  ) {
    return { type: "null" };
  }
  if (t.isTSUnknownKeyword(node) || t.isTSAnyKeyword(node)) return {};
  if (t.isTSLiteralType(node)) return literalSchema(node);
  if (t.isTSArrayType(node)) {
    return { type: "array", items: schemaFromType(node.elementType, ctx) };
  }
  if (t.isTSUnionType(node)) {
    const nonUndefined = node.types.filter((item) => !t.isTSUndefinedKeyword(item));
    const variants = (nonUndefined.length ? nonUndefined : node.types).map((item) =>
      schemaFromType(item, ctx),
    );
    const stringValues = variants
      .map((variant) => variant.const)
      .filter((value): value is string => typeof value === "string");
    if (stringValues.length === variants.length) {
      return { type: "string", enum: stringValues };
    }
    const numberValues = variants
      .map((variant) => variant.const)
      .filter((value): value is number => typeof value === "number");
    if (numberValues.length === variants.length) {
      return {
        type: numberValues.every((value) => Number.isInteger(value))
          ? "integer"
          : "number",
        enum: numberValues,
      };
    }
    const booleanValues = variants
      .map((variant) => variant.const)
      .filter((value): value is boolean => typeof value === "boolean");
    if (booleanValues.length === variants.length) {
      return { type: "boolean" };
    }
    if (variants.length === 1) return variants[0]!;
    return { anyOf: variants };
  }
  if (t.isTSIntersectionType(node)) {
    const parts = node.types.map((item) => schemaFromType(item, ctx));
    const properties: Record<string, JsonSchema> = {};
    const required = new Set<string>();
    for (const part of parts) {
      if (part.type !== "object" || typeof part.properties !== "object") {
        throw new Error("intersection types are only supported for object shapes");
      }
      Object.assign(properties, part.properties as Record<string, JsonSchema>);
      if (Array.isArray(part.required)) {
        for (const req of part.required) {
          if (typeof req === "string") required.add(req);
        }
      }
    }
    return {
      type: "object",
      properties,
      additionalProperties: false,
      ...(required.size ? { required: [...required] } : {}),
    };
  }
  if (t.isTSTypeLiteral(node)) {
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const member of node.members) {
      if (!t.isTSPropertySignature(member) || !member.typeAnnotation) {
        throw new Error("only typed object properties are supported");
      }
      const key = t.isIdentifier(member.key)
        ? member.key.name
        : t.isStringLiteral(member.key)
          ? member.key.value
          : null;
      if (!key) throw new Error("computed property names are unsupported");
      properties[key] = schemaFromType(member.typeAnnotation.typeAnnotation, ctx);
      if (!member.optional) required.push(key);
    }
    return {
      type: "object",
      properties,
      additionalProperties: false,
      ...(required.length ? { required } : {}),
    };
  }
  if (t.isTSTypeReference(node) && t.isIdentifier(node.typeName)) {
    const name = node.typeName.name;
    const typeParams = node.typeParameters?.params ?? [];
    if ((name === "Array" || name === "ReadonlyArray") && typeParams.length === 1) {
      return { type: "array", items: schemaFromType(typeParams[0]!, ctx) };
    }
    if (name === "Readonly" && typeParams.length === 1) {
      return schemaFromType(typeParams[0]!, ctx);
    }
    if (name === "Partial" && typeParams.length === 1) {
      const inner = schemaFromType(typeParams[0]!, ctx);
      if (inner.type !== "object") {
        throw new Error("Partial<T> requires an object type");
      }
      const copy = { ...inner };
      delete copy.required;
      return copy;
    }
    if (name === "Required" && typeParams.length === 1) {
      const inner = schemaFromType(typeParams[0]!, ctx);
      if (inner.type !== "object" || !inner.properties || typeof inner.properties !== "object") {
        throw new Error("Required<T> requires an object type");
      }
      const keys = Object.keys(inner.properties as Record<string, unknown>);
      return {
        ...inner,
        ...(keys.length ? { required: keys } : {}),
      };
    }
    if ((name === "Pick" || name === "Omit") && typeParams.length === 2) {
      const inner = schemaFromType(typeParams[0]!, ctx);
      if (inner.type !== "object" || !inner.properties || typeof inner.properties !== "object") {
        throw new Error(`${name}<T, K> requires an object type`);
      }
      const keySet = new Set(extractStringKeys(typeParams[1]!, ctx));
      const nextProps: Record<string, JsonSchema> = {};
      for (const [k, v] of Object.entries(inner.properties as Record<string, JsonSchema>)) {
        const keep = name === "Pick" ? keySet.has(k) : !keySet.has(k);
        if (keep) nextProps[k] = v;
      }
      const nextRequired = (Array.isArray(inner.required) ? inner.required : []).filter(
        (k): k is string => typeof k === "string" && k in nextProps,
      );
      return {
        type: "object",
        properties: nextProps,
        additionalProperties: false,
        ...(nextRequired.length ? { required: nextRequired } : {}),
      };
    }
    if (name === "Record" && typeParams.length === 2) {
      const valueSchema = schemaFromType(typeParams[1]!, ctx);
      if (t.isTSStringKeyword(typeParams[0]!)) {
        return { type: "object", additionalProperties: valueSchema };
      }
      const keys = extractStringKeys(typeParams[0]!, ctx);
      const properties: Record<string, JsonSchema> = {};
      for (const key of keys) properties[key] = valueSchema;
      return {
        type: "object",
        properties,
        required: keys,
        additionalProperties: false,
      };
    }
    if (typeParams.length === 0) {
      const resolved = resolveNamedTypeSchema(name, ctx);
      if (resolved) return resolved;
    }
    throw new Error(`unsupported TypeScript type reference: ${name}`);
  }
  throw new Error(`unsupported TypeScript type: ${node.type}`);
}

function handlerFunction(
  node:
    | t.Expression
    | t.SpreadElement
    | t.JSXNamespacedName
    | t.ArgumentPlaceholder,
) {
  if (t.isArrowFunctionExpression(node) || t.isFunctionExpression(node))
    return node;
  return null;
}

function inputSchema(
  fn: t.ArrowFunctionExpression | t.FunctionExpression,
  ctx: TypeResolutionContext,
): JsonSchema {
  if (fn.params.length === 0) {
    return { type: "object", properties: {}, additionalProperties: false };
  }
  if (
    fn.params.length > 2 ||
    (!t.isIdentifier(fn.params[0]) && !t.isObjectPattern(fn.params[0]))
  ) {
    throw new Error(
      "handler must have zero parameters, one typed input parameter, or (input, ctx)",
    );
  }
  const paramAnnotation = fn.params[0].typeAnnotation;
  const annotation = t.isTSTypeAnnotation(paramAnnotation)
    ? paramAnnotation.typeAnnotation
    : undefined;
  if (!annotation) {
    // Allow `(_input, ctx)` when first param is intentionally unused placeholder starting with `_`
    if (t.isIdentifier(fn.params[0]) && fn.params[0].name.startsWith("_")) {
      return { type: "object", properties: {}, additionalProperties: false };
    }
    throw new Error("handler input parameter needs a TypeScript type");
  }
  return schemaFromType(annotation, ctx);
}

function hasValueReturn(
  fn: t.ArrowFunctionExpression | t.FunctionExpression,
): boolean {
  if (!t.isBlockStatement(fn.body)) return true;
  let found = false;
  traverseAst(fn.body, {
    noScope: true,
    ReturnStatement(path) {
      if (path.node.argument) found = true;
    },
  });
  return found;
}

function outputSchema(
  fn: t.ArrowFunctionExpression | t.FunctionExpression,
  ctx: TypeResolutionContext,
): JsonSchema {
  const annotation = t.isTSTypeAnnotation(fn.returnType)
    ? fn.returnType.typeAnnotation
    : undefined;
  if (annotation) {
    if (
      t.isTSTypeReference(annotation) &&
      t.isIdentifier(annotation.typeName, { name: "Promise" }) &&
      annotation.typeParameters?.params.length === 1
    ) {
      return schemaFromType(annotation.typeParameters.params[0], ctx);
    }
    return schemaFromType(annotation, ctx);
  }
  if (!hasValueReturn(fn)) return { type: "null" };
  throw new Error(
    "handler return type must be explicit when it returns a value",
  );
}

function jsDoc(path: NodePath<t.VariableDeclarator>): string {
  const declaration = path.parentPath?.node;
  const exportNode = path.parentPath?.parentPath?.node;
  const comments = [
    ...(declaration?.leadingComments ?? []),
    ...(exportNode?.leadingComments ?? []),
  ];
  const comment = comments
    .reverse()
    .find((item) => item.type === "CommentBlock");
  if (!comment) return "";
  return comment.value
    .split("\n")
    .map((line) => line.replace(/^\s*\*\s?/, "").trim())
    .filter((line) => line && !line.startsWith("@"))
    .join(" ");
}

function staticJsonValue(
  node: t.Node,
  path: NodePath<t.VariableDeclarator>,
  seen = new Set<string>(),
): unknown {
  if (
    t.isStringLiteral(node) ||
    t.isNumericLiteral(node) ||
    t.isBooleanLiteral(node)
  ) {
    return node.value;
  }
  if (t.isNullLiteral(node)) return null;
  if (t.isArrayExpression(node)) {
    return node.elements.map((element) => {
      if (!element || t.isSpreadElement(element)) {
        throw new Error("schema arrays cannot contain holes or spreads");
      }
      return staticJsonValue(element, path, seen);
    });
  }
  if (t.isObjectExpression(node)) {
    const result: Record<string, unknown> = {};
    for (const property of node.properties) {
      if (!t.isObjectProperty(property) || property.computed) {
        throw new Error("schema objects cannot contain methods or spreads");
      }
      const key = t.isIdentifier(property.key)
        ? property.key.name
        : t.isStringLiteral(property.key)
          ? property.key.value
          : null;
      if (!key) throw new Error("schema keys must be identifiers or strings");
      result[key] = staticJsonValue(property.value, path, seen);
    }
    return result;
  }
  if (t.isIdentifier(node)) {
    if (seen.has(node.name))
      throw new Error(`circular schema const: ${node.name}`);
    const binding = path.scope.getBinding(node.name);
    const declarator = binding?.path;
    if (!declarator?.isVariableDeclarator() || !declarator.node.init) {
      throw new Error(`schema identifier is not a local const: ${node.name}`);
    }
    const nextSeen = new Set(seen).add(node.name);
    return staticJsonValue(declarator.node.init, path, nextSeen);
  }
  if (t.isTSAsExpression(node) || t.isTSSatisfiesExpression(node)) {
    return staticJsonValue(node.expression, path, seen);
  }
  throw new Error(`schema contains dynamic expression: ${node.type}`);
}

function shouldInclude(id: string, include: string | RegExp): boolean {
  const clean = id.split("?", 1)[0];
  if (!/\.[cm]?[jt]sx?$/.test(clean) || clean.includes("node_modules"))
    return false;
  return typeof include === "string"
    ? clean.includes(include)
    : include.test(clean);
}

type ToolTier = "observe" | "query" | "navigate" | "mutate";

type BuildDescriptor = {
  name: string;
  namespace?: string;
  deferLoading?: boolean;
  version: string;
  description: string;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  tier?: ToolTier;
  sideEffect: "none" | "ui" | "external";
  replayPolicy: "safe" | "idempotency-key" | "never";
  riskLevel: "low" | "medium" | "high";
  requiresConfirmation: boolean;
  maxOutputBytes?: number;
  resource?: {
    namespace: string;
    operation: "search" | "get" | "action";
    action?: string;
    inputKey?: string;
  };
};

function withTier(descriptor: BuildDescriptor): BuildDescriptor {
  return { ...descriptor, tier: buildTier(descriptor) };
}

/** Mirrors `deriveToolTier` in the protocol package, which cannot be imported here. */
function buildTier(descriptor: BuildDescriptor): ToolTier {
  if (descriptor.tier) return descriptor.tier;
  if (descriptor.sideEffect === "external") return "mutate";
  if (descriptor.riskLevel === "high" || descriptor.requiresConfirmation) {
    return "mutate";
  }
  if (descriptor.sideEffect === "none") {
    return descriptor.replayPolicy === "safe" ? "query" : "navigate";
  }
  return "navigate";
}

function staticToolOptions(
  options: t.ObjectExpression | undefined,
  path: NodePath<t.VariableDeclarator>,
): Partial<BuildDescriptor> {
  if (!options) return {};
  const allowed = new Set([
    "version",
    "tier",
    "sideEffect",
    "replayPolicy",
    "riskLevel",
    "requiresConfirmation",
    "maxOutputBytes",
  ]);
  const values: Record<string, unknown> = {};
  for (const property of options.properties) {
    if (!t.isObjectProperty(property) || property.computed) continue;
    const key = t.isIdentifier(property.key)
      ? property.key.name
      : t.isStringLiteral(property.key)
        ? property.key.value
        : "";
    if (allowed.has(key)) values[key] = staticJsonValue(property.value, path);
  }
  if (values.version !== undefined && typeof values.version !== "string") {
    throw new Error("version must be a string literal");
  }
  if (
    values.tier !== undefined &&
    !["observe", "query", "navigate", "mutate"].includes(String(values.tier))
  ) {
    throw new Error("tier must be observe, query, navigate or mutate");
  }
  if (
    values.sideEffect !== undefined &&
    !["none", "ui", "external"].includes(String(values.sideEffect))
  ) {
    throw new Error("sideEffect must be none, ui or external");
  }
  if (
    values.replayPolicy !== undefined &&
    !["safe", "idempotency-key", "never"].includes(String(values.replayPolicy))
  ) {
    throw new Error("replayPolicy is invalid");
  }
  if (
    values.riskLevel !== undefined &&
    !["low", "medium", "high"].includes(String(values.riskLevel))
  ) {
    throw new Error("riskLevel must be low, medium or high");
  }
  if (
    values.requiresConfirmation !== undefined &&
    typeof values.requiresConfirmation !== "boolean"
  ) {
    throw new Error("requiresConfirmation must be a boolean literal");
  }
  if (
    values.maxOutputBytes !== undefined &&
    (typeof values.maxOutputBytes !== "number" || values.maxOutputBytes <= 0)
  ) {
    throw new Error("maxOutputBytes must be a positive number literal");
  }
  return values as Partial<BuildDescriptor>;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function objectKey(property: t.ObjectMember): string | undefined {
  if (property.computed) return undefined;
  if (t.isIdentifier(property.key)) return property.key.name;
  if (t.isStringLiteral(property.key)) return property.key.value;
  return undefined;
}

function objectProperty(
  object: t.ObjectExpression,
  name: string,
): t.ObjectProperty | t.ObjectMethod | undefined {
  return object.properties.find(
    (property): property is t.ObjectProperty | t.ObjectMethod =>
      (t.isObjectProperty(property) || t.isObjectMethod(property)) &&
      objectKey(property) === name,
  );
}

function staticStringProperty(
  object: t.ObjectExpression,
  name: string,
  path: NodePath<t.VariableDeclarator>,
  required = true,
): string | undefined {
  const property = objectProperty(object, name);
  if (!property) {
    if (required) throw new Error(`${name} must be a string literal`);
    return undefined;
  }
  if (!t.isObjectProperty(property)) {
    throw new Error(`${name} must be a string literal`);
  }
  const value = staticJsonValue(property.value, path);
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} must be a non-empty string literal`);
  }
  return value.trim();
}

function emitResourceProviderDescriptors(
  options: t.ObjectExpression,
  path: NodePath<t.VariableDeclarator>,
  onDescriptor?: (descriptor: BuildDescriptor) => void,
): void {
  let namespace: string;
  let description: string;
  try {
    namespace = staticStringProperty(options, "namespace", path)!;
    description = staticStringProperty(options, "description", path)!;
  } catch (error) {
    throw path.buildCodeFrameError(
      `Cannot emit Resource Provider manifest: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const safeNamespace = namespace.replace(/[^a-zA-Z0-9_-]/gu, "_");
  const base = {
    namespace: safeNamespace,
    version: "1.0.0",
    riskLevel: "low" as const,
    requiresConfirmation: false,
  };
  onDescriptor?.({
    ...base,
    name: `${safeNamespace}_search`,
    description: `Search ${description}. Use this for lists, discovery, status and ambiguous names.`,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        cursor: { type: "string" },
        filters: { type: "object" },
      },
      additionalProperties: false,
    },
    tier: "query",
    sideEffect: "none",
    replayPolicy: "safe",
    deferLoading: true,
    resource: {
      namespace: safeNamespace,
      operation: "search",
      inputKey: "query",
    },
  });

  if (objectProperty(options, "get")) {
    onDescriptor?.({
      ...base,
      name: `${safeNamespace}_get`,
      description: `Get one ${description} resource by its stable id.`,
      inputSchema: {
        type: "object",
        properties: { id: { type: "string", minLength: 1 } },
        required: ["id"],
        additionalProperties: false,
      },
      tier: "query",
      sideEffect: "none",
      replayPolicy: "safe",
      deferLoading: true,
      resource: {
        namespace: safeNamespace,
        operation: "get",
        inputKey: "id",
      },
    });
  }

  const actionsProperty = objectProperty(options, "actions");
  if (!actionsProperty || !t.isObjectProperty(actionsProperty)) return;
  if (!t.isObjectExpression(actionsProperty.value)) {
    throw path.buildCodeFrameError(
      "Cannot emit Resource Provider manifest: actions must be an object literal",
    );
  }
  for (const actionProperty of actionsProperty.value.properties) {
    if (
      !t.isObjectProperty(actionProperty) ||
      !t.isObjectExpression(actionProperty.value)
    ) {
      throw path.buildCodeFrameError(
        "Cannot emit Resource Provider manifest: every action must be an object literal",
      );
    }
    const action = objectKey(actionProperty);
    if (!action) {
      throw path.buildCodeFrameError(
        "Cannot emit Resource Provider manifest: action keys must be static",
      );
    }
    const definition = actionProperty.value;
    let toolName: string;
    let actionDescription: string;
    let tier: ToolTier;
    try {
      toolName =
        staticStringProperty(definition, "toolName", path, false) ??
        `${safeNamespace}_${action}`;
      actionDescription = staticStringProperty(
        definition,
        "description",
        path,
      )!;
      const declaredTier = staticStringProperty(
        definition,
        "tier",
        path,
        false,
      );
      if (
        declaredTier &&
        !["observe", "query", "navigate"].includes(declaredTier)
      ) {
        throw new Error(
          "resource action tier must be observe, query or navigate",
        );
      }
      tier = (declaredTier as ToolTier | undefined) ?? "navigate";
    } catch (error) {
      throw path.buildCodeFrameError(
        `Cannot emit Resource Provider action ${action}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    let extraProperties: Record<string, unknown> = {};
    let extraRequired: string[] = [];
    const inputSchemaProp = objectProperty(definition, "inputSchema");
    if (inputSchemaProp && t.isObjectProperty(inputSchemaProp)) {
      try {
        const parsed = staticJsonValue(inputSchemaProp.value, path) as {
          properties?: Record<string, unknown>;
          required?: string[];
        };
        if (parsed?.properties && typeof parsed.properties === "object") {
          extraProperties = parsed.properties;
        }
        if (Array.isArray(parsed?.required)) {
          extraRequired = parsed.required.filter(
            (item): item is string => typeof item === "string",
          );
        }
      } catch (error) {
        throw path.buildCodeFrameError(
          `Cannot emit Resource Provider action ${action} inputSchema: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    onDescriptor?.({
      ...base,
      name: toolName,
      description: actionDescription,
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1 },
          ...extraProperties,
        },
        required: Array.from(new Set(["query", ...extraRequired])),
        additionalProperties: false,
      },
      tier,
      sideEffect: "ui",
      replayPolicy: "safe",
      resource: {
        namespace: safeNamespace,
        operation: "action",
        action,
        inputKey: "query",
      },
    });
  }
}

export function transformSpotlightClientTools(
  code: string,
  id: string,
  onDescriptor?: (descriptor: BuildDescriptor) => void,
  options?: { aliases?: Record<string, string> },
) {
  if (
    !code.includes("defineClientTool") &&
    !code.includes("defineResourceProvider")
  ) {
    return null;
  }
  const cleanId = id.split("?", 1)[0]!;
  const ast = parse(code, {
    sourceType: "module",
    plugins: ["typescript", "jsx"],
    sourceFilename: cleanId,
  });
  const moduleCache = new Map<string, ModuleTypeIndex>();
  moduleCache.set(cleanId, indexProgramTypes(ast, cleanId));
  const typeCtx: TypeResolutionContext = {
    currentFile: cleanId,
    moduleCache,
    visiting: new Set<string>(),
    aliasMap: options?.aliases,
  };
  const edits: Array<
    | { kind: "insert"; position: number; text: string }
    | { kind: "replace"; start: number; end: number; text: string }
  > = [];
  traverseAst(ast, {
    VariableDeclarator(path) {
      if (!t.isIdentifier(path.node.id) || !t.isCallExpression(path.node.init))
        return;
      const call = path.node.init;
      if (t.isIdentifier(call.callee, { name: "defineResourceProvider" })) {
        const options = call.arguments[0];
        if (!t.isObjectExpression(options)) {
          throw path.buildCodeFrameError(
            "defineResourceProvider options must be an object literal",
          );
        }
        emitResourceProviderDescriptors(options, path, onDescriptor);
        return;
      }
      if (!t.isIdentifier(call.callee, { name: "defineClientTool" })) return;
      if (call.arguments.length < 1 || call.arguments.length > 2) {
        throw path.buildCodeFrameError(
          "defineClientTool expects handler and optional options",
        );
      }
      const fn = handlerFunction(call.arguments[0]);
      if (!fn)
        throw path.buildCodeFrameError(
          "defineClientTool handler must be inline",
        );
      const description = jsDoc(path);
      if (!description) {
        throw path.buildCodeFrameError(
          `Client tool ${path.node.id.name} needs a JSDoc description`,
        );
      }
      const optionArg = call.arguments[1];
      if (optionArg && !t.isObjectExpression(optionArg)) {
        throw path.buildCodeFrameError(
          "Client tool options must be an object literal",
        );
      }
      let descriptorOptions: Partial<BuildDescriptor> = {};
      try {
        descriptorOptions = staticToolOptions(optionArg, path);
      } catch (error) {
        throw path.buildCodeFrameError(
          `Invalid static options for ${path.node.id.name}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const hasExplicitSchema = optionArg?.properties.some(
        (property) =>
          t.isObjectProperty(property) &&
          t.isIdentifier(property.key, { name: "schema" }),
      );
      let schema: { input: JsonSchema; output?: JsonSchema } | undefined;
      if (!hasExplicitSchema) {
        try {
          schema = {
            input: inputSchema(fn, typeCtx),
            output: outputSchema(fn, typeCtx),
          };
        } catch (error) {
          throw path.buildCodeFrameError(
            `Cannot infer schema for ${path.node.id.name}: ${error instanceof Error ? error.message : String(error)}. Add { schema: { input, output } } as the second argument.`,
          );
        }
      }
      const generated = [
        `name:${JSON.stringify(path.node.id.name)}`,
        `description:${JSON.stringify(description)}`,
        ...(schema ? [`schema:${JSON.stringify(schema)}`] : []),
      ].join(",");
      if (schema) {
        onDescriptor?.(
          withTier({
            name: path.node.id.name,
            version: "1.0.0",
            description,
            inputSchema: schema.input,
            outputSchema: schema.output,
            sideEffect: "ui",
            replayPolicy: "never",
            riskLevel: "low",
            requiresConfirmation: false,
            ...descriptorOptions,
          }),
        );
      } else if (optionArg) {
        const schemaProperty = optionArg.properties.find(
          (property): property is t.ObjectProperty =>
            t.isObjectProperty(property) &&
            t.isIdentifier(property.key, { name: "schema" }),
        );
        if (schemaProperty) {
          try {
            const parsed = staticJsonValue(schemaProperty.value, path) as {
              input: JsonSchema;
              output?: JsonSchema;
            };
            if (!parsed?.input || typeof parsed.input !== "object") {
              throw new Error("schema.input must be an object");
            }
            onDescriptor?.(
              withTier({
                name: path.node.id.name,
                version: "1.0.0",
                description,
                inputSchema: parsed.input,
                outputSchema: parsed.output,
                sideEffect: "ui",
                replayPolicy: "never",
                riskLevel: "low",
                requiresConfirmation: false,
                ...descriptorOptions,
              }),
            );
          } catch (error) {
            if (onDescriptor) {
              throw path.buildCodeFrameError(
                `Cannot emit production schema for ${path.node.id.name}: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }
        }
      }
      if (optionArg) {
        edits.push({
          kind: "replace",
          start: optionArg.start!,
          end: optionArg.end!,
          text: `{ ...${code.slice(optionArg.start!, optionArg.end!)}, ${generated} }`,
        });
      } else {
        const gapBeforeClose = code.slice(
          call.arguments[0].end!,
          call.end! - 1,
        );
        const separator = gapBeforeClose.includes(",") ? "" : ",";
        edits.push({
          kind: "insert",
          position: call.end! - 1,
          text: `${separator} { ${generated} }`,
        });
      }
    },
  });
  if (!edits.length) return null;
  const magic = new MagicString(code);
  const editPosition = (edit: (typeof edits)[number]) =>
    edit.kind === "insert" ? edit.position : edit.start;
  for (const edit of edits.sort((a, b) => editPosition(b) - editPosition(a))) {
    if (edit.kind === "insert") magic.appendLeft(edit.position, edit.text);
    else magic.overwrite(edit.start, edit.end, edit.text);
  }
  return { code: magic.toString(), map: magic.generateMap({ hires: true }) };
}

export default function spotlightClientTools(
  options: SpotlightClientToolsOptions = {},
): Plugin {
  const include = options.include ?? "/src/";
  const descriptors = new Map<string, BuildDescriptor>();
  let productionBuild = false;
  return {
    name: "spotlight-client-tools",
    enforce: "pre",
    configResolved(config) {
      productionBuild =
        config.command === "build" && config.mode === "production";
      if (
        productionBuild &&
        (!options.projectId?.trim() || !options.frontendBuildId?.trim())
      ) {
        throw new Error(
          "spotlightClientTools: projectId and frontendBuildId are required for production builds",
        );
      }
    },
    transform(code, id) {
      if (!shouldInclude(id, include)) return null;
      return transformSpotlightClientTools(
        code,
        id,
        (descriptor) => {
          descriptors.set(descriptor.name, descriptor);
        },
        { aliases: options.aliases },
      );
    },
    generateBundle() {
      if (!productionBuild) return;
      if (descriptors.size === 0) {
        throw new Error(
          "spotlightClientTools: production manifest has no tools",
        );
      }
      const unsupported = [...descriptors.values()]
        .filter(
          (descriptor) =>
            descriptor.tier === "mutate" &&
            descriptor.requiresConfirmation !== true,
        )
        .map((descriptor) => descriptor.name);
      if (unsupported.length > 0) {
        throw new Error(
          `spotlightClientTools: "mutate" tier tools must set requiresConfirmation: true: ${unsupported.join(", ")}.`,
        );
      }
      const unsigned = {
        protocolVersion: "spotlight.capabilities/1" as const,
        projectId: options.projectId!.trim(),
        frontendBuildId: options.frontendBuildId!.trim(),
        tools: [...descriptors.values()].sort((a, b) =>
          a.name.localeCompare(b.name),
        ),
      };
      const manifest = {
        ...unsigned,
        manifestDigest: `sha256:${createHash("sha256")
          .update(stableJson(unsigned))
          .digest("hex")}`,
      };
      this.emitFile({
        type: "asset",
        fileName: options.manifestFileName ?? "spotlight-client-manifest.json",
        source: `${JSON.stringify(manifest, null, 2)}\n`,
      });
    },
  };
}
