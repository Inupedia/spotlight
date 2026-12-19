import { parse } from "@babel/parser";
import traverseImport, { type NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import MagicString from "magic-string";
import type { Plugin } from "vite";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  discoverVirtualAutoCatalog,
  type SpotlightBindingOverride,
} from "../node/scanner/projectScanner.js";
import {
  compileProjectSkills,
  emitPrecompiledSkillsModule,
} from "../node/capabilities/skillCompiler.js";

export type SpotlightDiscoveryMode = "reviewed" | "inferred" | "explicit";

export interface SpotlightClientToolsOptions {
  include?: string | RegExp;
  projectId?: string;
  frontendBuildId?: string;
  manifestFileName?: string;
  /** Optional path alias map (defaults to resolving `@/` to nearest `src/`). */
  aliases?: Record<string, string>;
  /**
   * 1.2 Discovery mode:
   * - `"reviewed"` (recommended for new projects): only explicit bindings & reviewed config enter runtime catalog.
   * - `"inferred"`: legacy bare `spotlight()` auto-discovery of safe L2 candidates (sensitive env/secrets still blocked).
   * - `"explicit"`: legacy `spotlightVitePlugin()` explicit-only mode without auto catalog injection.
   */
  discovery?: SpotlightDiscoveryMode;
  /**
   * Override runtime package specifier emitted by virtual modules & transforms.
   * Auto-resolves to `"@inupedia/spotlight/core"` when the consumer depends on `@inupedia/spotlight`,
   * otherwise `"@inupedia/spotlight-client/core"`.
   */
  runtimePackage?: string;
  /** Optional custom application skill roots relative to project root (defaults to `.spotlight/skills` and `.inupedia/skills`). */
  skillRoots?: readonly string[];
  /**
   * Automatically discover safe L2 Store & Service read/navigation capabilities
   * into `virtual:spotlight/catalog` with lazy dynamic `import()` and HMR.
   * Defaults to `true` in `spotlight()`, and `false` in legacy `spotlightClientTools()`.
   */
  autoDiscover?: boolean;
  /**
   * Automatically inject `import "virtual:spotlight/catalog"` into the entry file
   * calling `createSpotlight(...)` so zero manual virtual-module imports are needed.
   * Defaults to `true` in `spotlight()`, and `false` in legacy `spotlightClientTools()`.
   */
  autoInjectCatalog?: boolean;
  /**
   * Keep `@spotlight`-annotated `src/**` modules behind lazy dynamic `import()` inside
   * tool handlers so host route/engine code-splitting is preserved at startup (default: `true`).
   */
  lazyModules?: boolean;
  /** Optional path/symbol exclusion substrings for `autoDiscover`. */
  exclude?: string[];
  /** Optional semantic overrides or `confirm: true` GATED promotions for `autoDiscover`. */
  overrides?: Record<string, SpotlightBindingOverride>;
}

type JsonSchema = Record<string, unknown>;

const traverseAst = ((
  traverseImport as unknown as { default?: typeof traverseImport }
).default ?? traverseImport) as typeof traverseImport;

interface IndexedFunctionDecl {
  params: Array<t.FunctionParameter>;
  returnType?: t.TSTypeAnnotation | t.TypeAnnotation | t.Noop | null;
  leadingComments: readonly t.Comment[];
}

interface ModuleTypeIndex {
  filePath: string;
  aliases: Map<string, t.TSType>;
  interfaces: Map<string, t.TSInterfaceDeclaration>;
  constArrays: Map<string, t.ArrayExpression>;
  functions: Map<string, IndexedFunctionDecl>;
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
  const functions = new Map<string, IndexedFunctionDecl>();
  const imports = new Map<string, { source: string; imported: string }>();
  const reExports = new Map<string, { source: string; imported: string }>();
  const starExports: string[] = [];

  const indexVariableDeclaration = (
    decl: t.VariableDeclaration,
    extraComments: readonly t.Comment[] = [],
  ) => {
    for (const declarator of decl.declarations) {
      if (!t.isIdentifier(declarator.id)) continue;
      const arr = unwrapConstArrayExpression(declarator.init);
      if (arr) constArrays.set(declarator.id.name, arr);
      if (
        declarator.init &&
        (t.isArrowFunctionExpression(declarator.init) ||
          t.isFunctionExpression(declarator.init))
      ) {
        functions.set(declarator.id.name, {
          params: declarator.init.params as Array<t.FunctionParameter>,
          returnType: declarator.init.returnType,
          leadingComments: [
            ...(decl.leadingComments ?? []),
            ...extraComments,
          ],
        });
      }
    }
  };

  for (const stmt of ast.program.body) {
    if (t.isTSTypeAliasDeclaration(stmt)) {
      aliases.set(stmt.id.name, stmt.typeAnnotation);
    } else if (t.isTSInterfaceDeclaration(stmt)) {
      interfaces.set(stmt.id.name, stmt);
    } else if (t.isFunctionDeclaration(stmt) && stmt.id) {
      functions.set(stmt.id.name, {
        params: stmt.params as Array<t.FunctionParameter>,
        returnType: stmt.returnType,
        leadingComments: stmt.leadingComments ?? [],
      });
    } else if (t.isVariableDeclaration(stmt)) {
      indexVariableDeclaration(stmt);
    } else if (t.isExportNamedDeclaration(stmt)) {
      if (stmt.declaration) {
        if (t.isTSTypeAliasDeclaration(stmt.declaration)) {
          aliases.set(stmt.declaration.id.name, stmt.declaration.typeAnnotation);
        } else if (t.isTSInterfaceDeclaration(stmt.declaration)) {
          interfaces.set(stmt.declaration.id.name, stmt.declaration);
        } else if (
          t.isFunctionDeclaration(stmt.declaration) &&
          stmt.declaration.id
        ) {
          functions.set(stmt.declaration.id.name, {
            params: stmt.declaration.params as Array<t.FunctionParameter>,
            returnType: stmt.declaration.returnType,
            leadingComments: [
              ...(stmt.declaration.leadingComments ?? []),
              ...(stmt.leadingComments ?? []),
            ],
          });
        } else if (t.isVariableDeclaration(stmt.declaration)) {
          indexVariableDeclaration(
            stmt.declaration,
            stmt.leadingComments ?? [],
          );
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
    functions,
    imports,
    reExports,
    starExports,
  };
}

function resolveIndexedFunction(
  fnName: string,
  ctx: TypeResolutionContext,
): { decl: IndexedFunctionDecl; fileCtx: TypeResolutionContext } | null {
  const visitKey = `${ctx.currentFile}#fn:${fnName}`;
  if (ctx.visiting.has(visitKey)) return null;
  const mod = ctx.moduleCache.get(ctx.currentFile);
  if (!mod) return null;
  ctx.visiting.add(visitKey);
  try {
    const local = mod.functions.get(fnName);
    if (local) return { decl: local, fileCtx: ctx };
    const imported = mod.imports.get(fnName) ?? mod.reExports.get(fnName);
    if (imported) {
      const targetFile = resolveImportFilePath(
        ctx.currentFile,
        imported.source,
        ctx.aliasMap,
      );
      if (!targetFile) return null;
      const targetMod = loadModuleTypeIndex(targetFile, ctx);
      if (!targetMod) return null;
      return resolveIndexedFunction(imported.imported, {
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
      const resolved = resolveIndexedFunction(fnName, {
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
  if (id.includes("?vue&type=template") || id.includes("?vue&type=style") || id.includes("?vue&type=custom")) {
    return false;
  }
  const clean = id.split("?", 1)[0]!;
  if ((!/\.[cm]?[jt]sx?$/.test(clean) && !clean.endsWith(".vue")) || clean.includes("node_modules"))
    return false;
  if (/(?:^|\/)spotlight\.(?:config|generated)\.[cm]?[jt]s$/u.test(clean)) {
    return true;
  }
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

function staticObjectLiteralToJson(node: t.Node): unknown {
  if (
    t.isStringLiteral(node) ||
    t.isNumericLiteral(node) ||
    t.isBooleanLiteral(node)
  ) {
    return node.value;
  }
  if (t.isNullLiteral(node)) return null;
  if (t.isArrayExpression(node)) {
    return node.elements.map((el) => {
      if (!el || t.isSpreadElement(el)) {
        throw new Error("dynamic array spread");
      }
      return staticObjectLiteralToJson(el);
    });
  }
  if (t.isObjectExpression(node)) {
    const out: Record<string, unknown> = {};
    for (const prop of node.properties) {
      if (!t.isObjectProperty(prop) || prop.computed) {
        throw new Error("dynamic object property");
      }
      const key = t.isIdentifier(prop.key)
        ? prop.key.name
        : t.isStringLiteral(prop.key)
          ? prop.key.value
          : null;
      if (!key) throw new Error("unsupported object key");
      out[key] = staticObjectLiteralToJson(prop.value);
    }
    return out;
  }
  throw new Error(`dynamic schema expression: ${node.type}`);
}

function compileStaticParamsSpecToSchema(
  params?: Record<string, Record<string, unknown>>,
): JsonSchema {
  if (!params || Object.keys(params).length === 0) {
    return { type: "object", properties: {}, additionalProperties: false };
  }
  const properties: Record<string, Record<string, unknown>> = {};
  const required: string[] = [];
  for (const [key, spec] of Object.entries(params)) {
    if (!spec || typeof spec !== "object") continue;
    const node: Record<string, unknown> = {
      type: typeof spec.type === "string" ? spec.type : "string",
    };
    if (typeof spec.description === "string") node.description = spec.description;
    if (Array.isArray(spec.enum) && spec.enum.length > 0) node.enum = [...spec.enum];
    if (spec.default !== undefined) node.default = spec.default;
    if (spec.type === "array" && spec.items && typeof spec.items === "object") {
      const { required: _req, ...itemRest } = spec.items as Record<string, unknown>;
      node.items = itemRest;
    }
    if (
      spec.type === "object" &&
      spec.properties &&
      typeof spec.properties === "object"
    ) {
      const nested = compileStaticParamsSpecToSchema(
        spec.properties as Record<string, Record<string, unknown>>,
      );
      node.properties = nested.properties as Record<string, unknown>;
      if (nested.required) node.required = nested.required;
      node.additionalProperties = false;
    }
    properties[key] = node;
    if (spec.required === true) required.push(key);
  }
  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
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

interface ParsedSpotlightJsDoc {
  hasSpotlightTag: boolean;
  customToolName?: string;
  description: string;
  paramDescriptions: Map<string, string>;
  confirm: boolean;
  tier?: ToolTier;
}

function parseSpotlightJsDocFromComments(
  comments: readonly t.Comment[],
): ParsedSpotlightJsDoc {
  const block = [...comments]
    .reverse()
    .find((item) => item.type === "CommentBlock");
  const paramDescriptions = new Map<string, string>();
  if (!block) {
    return {
      hasSpotlightTag: false,
      description: "",
      paramDescriptions,
      confirm: false,
    };
  }
  const descLines: string[] = [];
  let hasSpotlightTag = false;
  let customToolName: string | undefined;
  let confirm = false;
  let tier: ToolTier | undefined;

  for (const rawLine of block.value.split("\n")) {
    const line = rawLine.replace(/^\s*\*\s?/, "").trim();
    if (!line) continue;
    if (/^@spotlight(?:\s+([A-Za-z0-9_.-]+))?(?:\s|$)/u.test(line)) {
      hasSpotlightTag = true;
      const m = line.match(/^@spotlight(?:\s+([A-Za-z0-9_.-]+))?/u);
      if (m?.[1]) customToolName = m[1];
      continue;
    }
    if (/^@(?:confirm|requiresConfirmation)\b/u.test(line)) {
      confirm = true;
      continue;
    }
    const tierMatch = line.match(
      /^@tier\s+(observe|query|navigate|mutate)\b/u,
    );
    if (tierMatch?.[1]) {
      tier = tierMatch[1] as ToolTier;
      continue;
    }
    const paramMatch = line.match(
      /^@param\s+(?:\{[^}]+\}\s+)?([A-Za-z0-9_$]+)\s*(?:-\s*)?(.*)$/u,
    );
    if (paramMatch?.[1]) {
      if (paramMatch[2]?.trim()) {
        paramDescriptions.set(paramMatch[1], paramMatch[2].trim());
      }
      continue;
    }
    if (!line.startsWith("@")) {
      descLines.push(line);
    }
  }

  return {
    hasSpotlightTag,
    customToolName,
    description: descLines.join(" ").trim(),
    paramDescriptions,
    confirm,
    tier,
  };
}

function isFunctionTypeAnnotation(node: t.TSType | undefined): boolean {
  if (!node) return false;
  if (t.isTSParenthesizedType(node)) {
    return isFunctionTypeAnnotation(node.typeAnnotation);
  }
  if (t.isTSFunctionType(node)) return true;
  if (t.isTSUnionType(node)) {
    const nonUndef = node.types.filter(
      (member) => !t.isTSUndefinedKeyword(member) && !t.isTSNullKeyword(member),
    );
    return nonUndef.length > 0 && nonUndef.every(isFunctionTypeAnnotation);
  }
  return false;
}

function classifyOptionalCallbackParam(rawParam: t.FunctionParameter): {
  isCallback: boolean;
  isProgressCallback: boolean;
} {
  const hasDefault = t.isAssignmentPattern(rawParam);
  const param = hasDefault ? rawParam.left : rawParam;
  if (!t.isIdentifier(param)) {
    return { isCallback: false, isProgressCallback: false };
  }
  if (!param.optional && !hasDefault) {
    return { isCallback: false, isProgressCallback: false };
  }
  const ann = t.isTSTypeAnnotation(param.typeAnnotation)
    ? param.typeAnnotation.typeAnnotation
    : undefined;
  if (!isFunctionTypeAnnotation(ann)) {
    return { isCallback: false, isProgressCallback: false };
  }
  return {
    isCallback: true,
    isProgressCallback:
      param.name === "onProgress" || param.name === "reportProgress",
  };
}

function deriveSideEffectFromDoc(
  doc: Pick<ParsedSpotlightJsDoc, "confirm" | "tier">,
): "none" | "ui" | "external" {
  if (doc.confirm) return "external";
  if (doc.tier === "query" || doc.tier === "observe") return "none";
  return "ui";
}

function inferExposedFunctionBinding(
  fnName: string,
  decl: IndexedFunctionDecl,
  doc: ParsedSpotlightJsDoc,
  fileCtx: TypeResolutionContext,
): {
  inputSchema: JsonSchema;
  callAdapterJs: (targetRef: string) => string;
} {
  if (decl.params.length === 0) {
    return {
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      callAdapterJs: (ref) => `() => ${ref}()`,
    };
  }

  const paramEntries = decl.params.map((rawParam) => ({
    rawParam,
    callbackInfo: classifyOptionalCallbackParam(rawParam),
  }));
  const valueEntries = paramEntries.filter((e) => !e.callbackInfo.isCallback);
  const hasAnyCallback = paramEntries.some((e) => e.callbackInfo.isCallback);

  if (valueEntries.length === 0) {
    const cbArgs = paramEntries
      .map((e) =>
        e.callbackInfo.isProgressCallback ? "__ctx?.reportProgress" : "undefined",
      )
      .join(", ");
    return {
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      callAdapterJs: (ref) => `(_input, __ctx) => ${ref}(${cbArgs})`,
    };
  }

  // Single object/destructured value parameter (plus optional trailing callbacks): pass input object directly!
  if (valueEntries.length === 1 && paramEntries[0] && !paramEntries[0].callbackInfo.isCallback) {
    const p0 = valueEntries[0]!.rawParam;
    const unwrapped = t.isAssignmentPattern(p0) ? p0.left : p0;
    const ann =
      (t.isIdentifier(unwrapped) || t.isObjectPattern(unwrapped)) &&
      t.isTSTypeAnnotation(unwrapped.typeAnnotation)
        ? unwrapped.typeAnnotation.typeAnnotation
        : undefined;
    const trailingCbArgs = paramEntries
      .slice(1)
      .map((e) =>
        e.callbackInfo.isProgressCallback ? "__ctx?.reportProgress" : "undefined",
      );
    const buildDirectObjAdapter = (ref: string) => {
      if (!hasAnyCallback) return `(__input) => ${ref}(__input ?? {})`;
      const allArgs = ["__input ?? {}", ...trailingCbArgs].join(", ");
      return `(__input, __ctx) => ${ref}(${allArgs})`;
    };
    if (t.isObjectPattern(unwrapped) && ann) {
      const schema = schemaFromType(ann, fileCtx);
      return {
        inputSchema: schema,
        callAdapterJs: buildDirectObjAdapter,
      };
    }
    if (t.isIdentifier(unwrapped) && ann) {
      const schema = schemaFromType(ann, fileCtx);
      if (schema.type === "object" && schema.properties) {
        return {
          inputSchema: schema,
          callAdapterJs: buildDirectObjAdapter,
        };
      }
    }
  }

  // Scalar or multi-parameter function `(a: T1, b?: T2)` -> wrap into `{ a, b }`!
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  const callArgExprs: string[] = [];

  for (let idx = 0; idx < paramEntries.length; idx += 1) {
    const { rawParam, callbackInfo } = paramEntries[idx]!;
    if (callbackInfo.isCallback) {
      callArgExprs.push(
        callbackInfo.isProgressCallback ? "__ctx?.reportProgress" : "undefined",
      );
      continue;
    }
    const hasDefault = t.isAssignmentPattern(rawParam);
    const param = hasDefault ? rawParam.left : rawParam;
    if (!t.isIdentifier(param)) {
      throw new Error(
        `parameter ${idx + 1} of ${fnName} must be a named identifier (or single typed object parameter)`,
      );
    }
    const paramName = param.name;
    callArgExprs.push(`(__input ?? {})[${JSON.stringify(paramName)}]`);
    let propSchema: JsonSchema = { type: "string" };
    if (t.isTSTypeAnnotation(param.typeAnnotation)) {
      propSchema = {
        ...schemaFromType(param.typeAnnotation.typeAnnotation, fileCtx),
      };
    } else if (hasDefault && t.isAssignmentPattern(rawParam)) {
      if (t.isBooleanLiteral(rawParam.right)) propSchema = { type: "boolean" };
      else if (t.isNumericLiteral(rawParam.right))
        propSchema = { type: "number" };
      else if (t.isStringLiteral(rawParam.right))
        propSchema = { type: "string" };
    } else {
      throw new Error(
        `parameter "${paramName}" of ${fnName} needs a TypeScript type annotation`,
      );
    }
    const paramDoc = doc.paramDescriptions.get(paramName);
    if (paramDoc && !propSchema.description) {
      propSchema.description = paramDoc;
    }
    properties[paramName] = propSchema;
    if (!param.optional && !hasDefault) {
      required.push(paramName);
    }
  }

  const schema: JsonSchema = {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
  const argsExpr = callArgExprs.join(", ");
  return {
    inputSchema: schema,
    callAdapterJs: (ref) =>
      hasAnyCallback
        ? `(__input, __ctx) => ${ref}(${argsExpr})`
        : `(__input) => ${ref}(${argsExpr})`,
  };
}

function emitUseSpotlightResourceDescriptors(
  nsValue: string,
  optionsObj: t.ObjectExpression,
  onDescriptor?: (descriptor: BuildDescriptor) => void,
): void {
  const safeNs = nsValue.trim().replace(/[^a-zA-Z0-9_-]/gu, "_") || "resource";
  const descProp = objectProperty(optionsObj, "description");
  const descVal =
    descProp && t.isObjectProperty(descProp) && t.isStringLiteral(descProp.value)
      ? descProp.value.value.trim()
      : safeNs;
  const base = {
    namespace: safeNs,
    version: "1.0.0",
    riskLevel: "low" as const,
    requiresConfirmation: false,
  };
  onDescriptor?.({
    ...base,
    name: `${safeNs}_search`,
    description: `检索${descVal}（支持关键词模糊匹配与可用状态查看）。`,
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "名称、编号或别名关键词；留空可列出前若干项",
        },
        onlyAvailable: {
          type: "boolean",
          description: "是否仅返回当前可用项",
        },
        limit: {
          type: "integer",
          description: "返回条数上限（默认 15）",
        },
      },
      additionalProperties: false,
    },
    tier: "query",
    sideEffect: "none",
    replayPolicy: "safe",
    resource: { namespace: safeNs, operation: "search", inputKey: "query" },
  });

  const actionsProp = objectProperty(optionsObj, "actions");
  if (
    !actionsProp ||
    !t.isObjectProperty(actionsProp) ||
    !t.isObjectExpression(actionsProp.value)
  ) {
    return;
  }
  for (const actionMember of actionsProp.value.properties) {
    if (
      !t.isObjectProperty(actionMember) ||
      !t.isObjectExpression(actionMember.value)
    ) {
      continue;
    }
    const actionKey = objectKey(actionMember);
    if (!actionKey) continue;
    const defObj = actionMember.value;
    const toolNameProp = objectProperty(defObj, "toolName");
    const toolName =
      toolNameProp &&
      t.isObjectProperty(toolNameProp) &&
      t.isStringLiteral(toolNameProp.value) &&
      toolNameProp.value.value.trim()
        ? toolNameProp.value.value.trim()
        : `${safeNs}_${actionKey}`;
    const actionDescProp = objectProperty(defObj, "description");
    const actionDescription =
      actionDescProp &&
      t.isObjectProperty(actionDescProp) &&
      t.isStringLiteral(actionDescProp.value)
        ? actionDescProp.value.value.trim()
        : toolName;
    onDescriptor?.({
      ...base,
      name: toolName,
      description: actionDescription,
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: `目标${descVal}的精确 ID、名称或关键词`,
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
      tier: "navigate",
      sideEffect: "ui",
      replayPolicy: "safe",
      resource: {
        namespace: safeNs,
        operation: "action",
        action: actionKey,
        inputKey: "query",
      },
    });
  }
}

export interface DescriptorEmitInfo {
  autoGlobal?: boolean;
  hasRuntimeGuard?: boolean;
}

export function transformSpotlightClientTools(
  code: string,
  id: string,
  onDescriptor?: (descriptor: BuildDescriptor, info?: DescriptorEmitInfo) => void,
  options?: { aliases?: Record<string, string>; runtimeImportSource?: string },
) {
  const cleanId = id.split("?", 1)[0]!;
  if (cleanId.endsWith(".vue")) {
    const scriptRegex = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    let vueMagic: MagicString | null = null;
    let match: RegExpExecArray | null;
    while ((match = scriptRegex.exec(code)) !== null) {
      // Skip `<script>` inside HTML comments `<!-- ... -->`
      const before = code.slice(0, match.index);
      const lastCommentOpen = before.lastIndexOf("<!--");
      const lastCommentClose = before.lastIndexOf("-->");
      if (lastCommentOpen > lastCommentClose) continue;
      const openTag = `<script${match[1] ?? ""}>`;
      const scriptBody = match[2] ?? "";
      const scriptStart = match.index + openTag.length;
      const scriptEnd = scriptStart + scriptBody.length;
      const inner = transformSpotlightClientTools(
        scriptBody,
        `${cleanId}.ts`,
        onDescriptor,
        options,
      );
      if (inner) {
        vueMagic ??= new MagicString(code);
        vueMagic.overwrite(scriptStart, scriptEnd, `\n${inner.code}\n`);
      }
    }
    if (!vueMagic) return null;
    return {
      code: vueMagic.toString(),
      map: vueMagic.generateMap({ hires: true }),
    };
  }

  if (
    !code.includes("defineClientTool") &&
    !code.includes("defineResourceProvider") &&
    !code.includes("@spotlight") &&
    !code.includes("spotlightExpose") &&
    !code.includes("defineSpotlightBindings") &&
    !code.includes("useSpotlight") &&
    !code.includes("createSpotlight")
  ) {
    return null;
  }
  const runtimePkg =
    options?.runtimeImportSource ?? "@inupedia/spotlight-client";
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
  const appendedRegistrations: string[] = [];
  let needsRuntimeHelpers = false;
  let needsVirtualManifestImport = false;

  const registerAnnotatedFunction = (
    localFnName: string,
    decl: IndexedFunctionDecl,
    nodeForError: NodePath,
  ) => {
    const doc = parseSpotlightJsDocFromComments(decl.leadingComments);
    if (!doc.hasSpotlightTag) return;
    const toolName = doc.customToolName || localFnName;
    const description = doc.description || toolName;
    let binding: ReturnType<typeof inferExposedFunctionBinding>;
    try {
      binding = inferExposedFunctionBinding(localFnName, decl, doc, typeCtx);
    } catch (error) {
      throw nodeForError.buildCodeFrameError(
        `Cannot infer @spotlight schema for ${localFnName}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const sideEffect = deriveSideEffectFromDoc(doc);
    const replayPolicy = doc.confirm ? ("never" as const) : ("safe" as const);
    const riskLevel = doc.confirm ? ("high" as const) : ("low" as const);
    const descriptor = withTier({
      name: toolName,
      version: "1.0.0",
      description,
      inputSchema: binding.inputSchema,
      tier: doc.tier,
      sideEffect,
      replayPolicy,
      riskLevel,
      requiresConfirmation: doc.confirm,
    });
    onDescriptor?.(descriptor, { autoGlobal: true, hasRuntimeGuard: false });
    needsRuntimeHelpers = true;
    appendedRegistrations.push(
      `__spotlightAutoReg(__spotlightDefineTool({` +
        `name:${JSON.stringify(descriptor.name)},` +
        `description:${JSON.stringify(descriptor.description)},` +
        `schema:{input:${JSON.stringify(descriptor.inputSchema)}},` +
        `tier:${JSON.stringify(descriptor.tier)},` +
        `sideEffect:${JSON.stringify(descriptor.sideEffect)},` +
        `replayPolicy:${JSON.stringify(descriptor.replayPolicy)},` +
        `riskLevel:${JSON.stringify(descriptor.riskLevel)},` +
        `requiresConfirmation:${JSON.stringify(descriptor.requiresConfirmation)},` +
        `handler:${binding.callAdapterJs(localFnName)}` +
        `}));`,
    );
  };

  traverseAst(ast, {
    ExportNamedDeclaration(path) {
      const decl = path.node.declaration;
      if (!decl) return;
      if (t.isFunctionDeclaration(decl) && decl.id) {
        const indexed =
          moduleCache.get(cleanId)?.functions.get(decl.id.name) ?? {
            params: decl.params as Array<t.FunctionParameter>,
            returnType: decl.returnType,
            leadingComments: [
              ...(decl.leadingComments ?? []),
              ...(path.node.leadingComments ?? []),
            ],
          };
        registerAnnotatedFunction(decl.id.name, indexed, path);
      } else if (t.isVariableDeclaration(decl)) {
        for (const declarator of decl.declarations) {
          if (
            t.isIdentifier(declarator.id) &&
            declarator.init &&
            (t.isArrowFunctionExpression(declarator.init) ||
              t.isFunctionExpression(declarator.init))
          ) {
            const indexed =
              moduleCache.get(cleanId)?.functions.get(declarator.id.name) ?? {
                params: declarator.init.params as Array<t.FunctionParameter>,
                returnType: declarator.init.returnType,
                leadingComments: [
                  ...(decl.leadingComments ?? []),
                  ...(path.node.leadingComments ?? []),
                ],
              };
            registerAnnotatedFunction(declarator.id.name, indexed, path);
          }
        }
      }
    },
    CallExpression(path) {
      if (t.isIdentifier(path.node.callee, { name: "createSpotlight" })) {
        if (
          !cleanId.includes("/packages/spotlight-vue/") &&
          !cleanId.includes("node_modules") &&
          !code.includes("virtual:spotlight-manifest")
        ) {
          needsVirtualManifestImport = true;
        }
        return;
      }
      if (t.isIdentifier(path.node.callee, { name: "useSpotlightResource" })) {
        const [nsArg, , optsArg] = path.node.arguments;
        if (t.isStringLiteral(nsArg) && t.isObjectExpression(optsArg)) {
          emitUseSpotlightResourceDescriptors(
            nsArg.value,
            optsArg,
            onDescriptor,
          );
        }
        return;
      }
      const isExpose =
        t.isIdentifier(path.node.callee, { name: "spotlightExpose" }) ||
        t.isIdentifier(path.node.callee, { name: "defineSpotlightBindings" });
      const isScopedUse = t.isIdentifier(path.node.callee, {
        name: "useSpotlight",
      });
      if (!isExpose && !isScopedUse) {
        return;
      }
      const arg0 = path.node.arguments[0];
      if (!t.isObjectExpression(arg0)) return;
      for (const prop of arg0.properties) {
        if (!t.isObjectProperty(prop) || prop.computed) continue;
        const toolName = objectKey(prop);
        if (!toolName) continue;
        if (t.isObjectExpression(prop.value)) {
          const inlineObj = prop.value;
          const descProp = objectProperty(inlineObj, "description");
          const description =
            descProp &&
            t.isObjectProperty(descProp) &&
            t.isStringLiteral(descProp.value)
              ? descProp.value.value.trim()
              : toolName;
          const schemaProp = objectProperty(inlineObj, "schema");
          const paramsProp = objectProperty(inlineObj, "params");
          const hasSchema = Boolean(schemaProp || paramsProp);
          const handlerProp =
            objectProperty(inlineObj, "handler") ??
            objectProperty(inlineObj, "fn");
          let inferredInput: JsonSchema = {
            type: "object",
            properties: {},
            additionalProperties: false,
          };
          let inferredDoc: ParsedSpotlightJsDoc | null = null;
          if (
            schemaProp &&
            t.isObjectProperty(schemaProp) &&
            t.isObjectExpression(schemaProp.value)
          ) {
            const inputProp = objectProperty(schemaProp.value, "input");
            if (
              inputProp &&
              t.isObjectProperty(inputProp) &&
              t.isObjectExpression(inputProp.value)
            ) {
              try {
                inferredInput = staticObjectLiteralToJson(inputProp.value) as JsonSchema;
              } catch {
                // fallback to default empty schema if dynamic
              }
            }
          } else if (
            paramsProp &&
            t.isObjectProperty(paramsProp) &&
            t.isObjectExpression(paramsProp.value)
          ) {
            try {
              const rawParams = staticObjectLiteralToJson(paramsProp.value) as Record<
                string,
                Record<string, unknown>
              >;
              inferredInput = compileStaticParamsSpecToSchema(rawParams);
              edits.push({
                kind: "insert",
                position: inlineObj.start! + 1,
                text: `schema:{input:${JSON.stringify(inferredInput)}},`,
              });
            } catch {
              // fallback to runtime paramsSpecToJsonSchema
            }
          } else if (!hasSchema && handlerProp && t.isObjectProperty(handlerProp)) {
            if (
              t.isArrowFunctionExpression(handlerProp.value) ||
              t.isFunctionExpression(handlerProp.value)
            ) {
              try {
                inferredInput = inputSchema(handlerProp.value, typeCtx);
                edits.push({
                  kind: "insert",
                  position: inlineObj.start! + 1,
                  text: `schema:{input:${JSON.stringify(inferredInput)}},`,
                });
              } catch {
                // leave runtime paramsSpecToJsonSchema fallback if untyped
              }
            } else if (t.isIdentifier(handlerProp.value)) {
              const targetLocalName = handlerProp.value.name;
              const resolved = resolveIndexedFunction(targetLocalName, typeCtx);
              if (resolved) {
                inferredDoc = parseSpotlightJsDocFromComments(
                  resolved.decl.leadingComments,
                );
                try {
                  const binding = inferExposedFunctionBinding(
                    toolName,
                    resolved.decl,
                    inferredDoc,
                    resolved.fileCtx,
                  );
                  inferredInput = binding.inputSchema;
                  edits.push({
                    kind: "insert",
                    position: inlineObj.start! + 1,
                    text: `schema:{input:${JSON.stringify(inferredInput)}},`,
                  });
                  edits.push({
                    kind: "replace",
                    start: handlerProp.start!,
                    end: handlerProp.end!,
                    text: `handler:${binding.callAdapterJs(targetLocalName)}`,
                  });
                } catch {
                  // fallback to runtime function invocation
                }
              }
            }
          }
          const resolvedDescription =
            descProp &&
            t.isObjectProperty(descProp) &&
            t.isStringLiteral(descProp.value)
              ? description
              : inferredDoc?.description || description;
          const tierProp = objectProperty(inlineObj, "tier");
          const declaredTier =
            tierProp &&
            t.isObjectProperty(tierProp) &&
            t.isStringLiteral(tierProp.value) &&
            ["observe", "query", "navigate", "mutate"].includes(
              tierProp.value.value,
            )
              ? (tierProp.value.value as ToolTier)
              : undefined;
          const confirmProp =
            objectProperty(inlineObj, "confirm") ??
            objectProperty(inlineObj, "requiresConfirmation");
          const confirm =
            Boolean(
              confirmProp &&
                t.isObjectProperty(confirmProp) &&
                t.isBooleanLiteral(confirmProp.value, { value: true }),
            ) || Boolean(inferredDoc?.confirm);
          const effectiveTier = declaredTier ?? inferredDoc?.tier;
          const sideEffect = deriveSideEffectFromDoc({
            confirm,
            tier: effectiveTier,
          });
          const hasRuntimeGuard = Boolean(
            objectProperty(inlineObj, "when") ||
              objectProperty(inlineObj, "ensure"),
          );
          onDescriptor?.(
            withTier({
              name: toolName,
              version: "1.0.0",
              description: resolvedDescription,
              inputSchema: inferredInput,
              tier: effectiveTier,
              ...(isScopedUse ? { deferLoading: true } : {}),
              sideEffect,
              replayPolicy: confirm ? "never" : "safe",
              riskLevel: confirm ? "high" : "low",
              requiresConfirmation: confirm,
            }),
            {
              autoGlobal: !isScopedUse,
              hasRuntimeGuard,
            },
          );
          continue;
        }
        if (!t.isIdentifier(prop.value)) continue;
        const targetLocalName = prop.value.name;
        const resolved = resolveIndexedFunction(targetLocalName, typeCtx);
        if (!resolved) continue;
        const doc = parseSpotlightJsDocFromComments(
          resolved.decl.leadingComments,
        );
        let binding: ReturnType<typeof inferExposedFunctionBinding>;
        try {
          binding = inferExposedFunctionBinding(
            toolName,
            resolved.decl,
            doc,
            resolved.fileCtx,
          );
        } catch (error) {
          throw path.buildCodeFrameError(
            `Cannot infer ${isScopedUse ? "useSpotlight" : "spotlightExpose"} schema for ${toolName}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        const description = doc.description || toolName;
        const sideEffect = deriveSideEffectFromDoc(doc);
        const replayPolicy = doc.confirm
          ? ("never" as const)
          : ("safe" as const);
        const riskLevel = doc.confirm ? ("high" as const) : ("low" as const);
        const descriptor = withTier({
          name: toolName,
          version: "1.0.0",
          description,
          inputSchema: binding.inputSchema,
          tier: doc.tier,
          ...(isScopedUse ? { deferLoading: true } : {}),
          sideEffect,
          replayPolicy,
          riskLevel,
          requiresConfirmation: doc.confirm,
        });
        onDescriptor?.(descriptor, {
          autoGlobal: !isScopedUse,
          hasRuntimeGuard: false,
        });
        needsRuntimeHelpers = true;
        const replacementToolExpr =
          `__spotlightDefineTool({` +
          `name:${JSON.stringify(descriptor.name)},` +
          `description:${JSON.stringify(descriptor.description)},` +
          `schema:{input:${JSON.stringify(descriptor.inputSchema)}},` +
          `tier:${JSON.stringify(descriptor.tier)},` +
          (isScopedUse ? "deferLoading:true," : "") +
          `sideEffect:${JSON.stringify(descriptor.sideEffect)},` +
          `replayPolicy:${JSON.stringify(descriptor.replayPolicy)},` +
          `riskLevel:${JSON.stringify(descriptor.riskLevel)},` +
          `requiresConfirmation:${JSON.stringify(descriptor.requiresConfirmation)},` +
          `handler:${binding.callAdapterJs(targetLocalName)}` +
          `})`;
        edits.push({
          kind: "replace",
          start: prop.start!,
          end: prop.end!,
          text: `${JSON.stringify(toolName)}: ${replacementToolExpr}`,
        });
      }
    },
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
  if (
    !edits.length &&
    !appendedRegistrations.length &&
    !needsVirtualManifestImport
  ) {
    return null;
  }
  const magic = new MagicString(code);
  const editPosition = (edit: (typeof edits)[number]) =>
    edit.kind === "insert" ? edit.position : edit.start;
  for (const edit of edits.sort((a, b) => editPosition(b) - editPosition(a))) {
    if (edit.kind === "insert") magic.appendLeft(edit.position, edit.text);
    else magic.overwrite(edit.start, edit.end, edit.text);
  }
  if (needsVirtualManifestImport) {
    magic.prepend(`import "virtual:spotlight-manifest";\n`);
  }
  if (needsRuntimeHelpers) {
    magic.prepend(
      `import { defineTool as __spotlightDefineTool, registerAutoDiscoveredTool as __spotlightAutoReg } from ${JSON.stringify(runtimePkg)};\n`,
    );
  }
  if (appendedRegistrations.length > 0) {
    magic.append(`\n${appendedRegistrations.join("\n")}\n`);
  }
  return { code: magic.toString(), map: magic.generateMap({ hires: true }) };
}

interface ScannedAnnotatedModules {
  configRoots: string[];
  annotatedSrcFiles: string[];
}

function scanSpotlightAnnotatedModulesSplit(rootDir: string): ScannedAnnotatedModules {
  const generatedRoots: string[] = [];
  const manualRoots: string[] = [];
  for (const genFile of [
    "spotlight.generated.ts",
    "spotlight.generated.mts",
    "spotlight.generated.js",
    "spotlight.generated.mjs",
  ]) {
    const candidate = join(rootDir, genFile);
    if (existsSync(candidate)) generatedRoots.push(candidate);
  }
  for (const rootConfig of [
    "spotlight.config.ts",
    "spotlight.config.mts",
    "spotlight.config.js",
    "spotlight.config.mjs",
  ]) {
    const candidate = join(rootDir, rootConfig);
    if (existsSync(candidate)) {
      manualRoots.push(candidate);
    }
  }
  const srcFound: string[] = [];
  const srcDir = join(rootDir, "src");
  if (existsSync(srcDir)) {
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (/\.[cm]?tsx?$/u.test(entry.name) && !entry.name.endsWith(".d.ts")) {
          try {
            const content = readFileSync(full, "utf8");
            if (
              content.includes("@spotlight") ||
              content.includes("spotlightExpose(") ||
              content.includes("defineSpotlightBindings(")
            ) {
              srcFound.push(full);
            }
          } catch {
            // ignore unreadable file
          }
        }
      }
    };
    walk(srcDir);
  }
  return {
    configRoots: [...generatedRoots, ...manualRoots],
    annotatedSrcFiles: [...new Set(srcFound.sort())],
  };
}

function inferProjectIdFromPackageJson(rootDir: string): string {
  const pkgPath = join(rootDir, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        name?: unknown;
      };
      if (typeof parsed.name === "string" && parsed.name.trim()) {
        const cleaned = parsed.name
          .trim()
          .replace(/^@[^/]+\//u, "")
          .replace(/[^a-zA-Z0-9._-]+/gu, "-");
        if (cleaned) return cleaned;
      }
    } catch {
      // ignore invalid package.json
    }
  }
  const dirBase = basename(rootDir).replace(/[^a-zA-Z0-9._-]+/gu, "-");
  return dirBase || "spotlight-app";
}

const VIRTUAL_CATALOG_ID = "virtual:spotlight/catalog";
const VIRTUAL_ACTIONS_ID = "virtual:spotlight/actions";
const VIRTUAL_RESOURCES_ID = "virtual:spotlight/resources";
const VIRTUAL_SKILLS_ID = "virtual:spotlight/skills";
const VIRTUAL_MANIFEST_ID = "virtual:spotlight-manifest";

const RESOLVED_VIRTUAL_CATALOG_ID = "\0virtual:spotlight/catalog";
const RESOLVED_VIRTUAL_RESOURCES_ID = "\0virtual:spotlight/resources";
const RESOLVED_VIRTUAL_SKILLS_ID = "\0virtual:spotlight/skills";

function resolvePublicRuntimePackage(
  rootDir: string,
  explicitRuntimePackage?: string,
): string {
  if (explicitRuntimePackage?.trim()) return explicitRuntimePackage.trim();
  const pkgPath = join(rootDir, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
      };
      if (
        pkg.dependencies?.["@inupedia/spotlight"] ||
        pkg.devDependencies?.["@inupedia/spotlight"] ||
        pkg.peerDependencies?.["@inupedia/spotlight"]
      ) {
        const installedPkgPath = join(
          rootDir,
          "node_modules",
          "@inupedia",
          "spotlight",
          "package.json",
        );
        if (existsSync(installedPkgPath)) {
          try {
            const installed = JSON.parse(
              readFileSync(installedPkgPath, "utf8"),
            ) as { exports?: Record<string, unknown> };
            if (installed.exports && !("./core" in installed.exports)) {
              return "@inupedia/spotlight";
            }
          } catch {
            // fallback to /core
          }
        }
        return "@inupedia/spotlight/core";
      }
    } catch {
      // ignore invalid package.json
    }
  }
  return "@inupedia/spotlight-client/core";
}

function resolveDiscoverySettings(
  options: SpotlightClientToolsOptions,
  defaults: { autoDiscover: boolean; autoInjectCatalog: boolean },
): { autoDiscover: boolean; autoInjectCatalog: boolean } {
  const mode = options.discovery;
  if (!mode) {
    return {
      autoDiscover: options.autoDiscover ?? defaults.autoDiscover,
      autoInjectCatalog: options.autoInjectCatalog ?? defaults.autoInjectCatalog,
    };
  }
  if (mode === "reviewed") {
    if (options.autoDiscover === true) {
      throw new Error(
        `spotlight: conflicting options — discovery: "reviewed" cannot be combined with autoDiscover: true.`,
      );
    }
    return {
      autoDiscover: false,
      autoInjectCatalog: options.autoInjectCatalog ?? true,
    };
  }
  if (mode === "explicit") {
    if (options.autoDiscover === true) {
      throw new Error(
        `spotlight: conflicting options — discovery: "explicit" cannot be combined with autoDiscover: true.`,
      );
    }
    return {
      autoDiscover: false,
      autoInjectCatalog: options.autoInjectCatalog ?? false,
    };
  }
  // mode === "inferred"
  if (options.autoDiscover === false) {
    throw new Error(
      `spotlight: conflicting options — discovery: "inferred" cannot be combined with autoDiscover: false.`,
    );
  }
  return {
    autoDiscover: true,
    autoInjectCatalog: options.autoInjectCatalog ?? true,
  };
}

export function spotlightClientTools(
  options: SpotlightClientToolsOptions = {},
): Plugin {
  const include = options.include ?? "/src/";
  const { autoDiscover, autoInjectCatalog } = resolveDiscoverySettings(options, {
    autoDiscover: false,
    autoInjectCatalog: false,
  });
  const lazyModules = options.lazyModules ?? true;
  const descriptors = new Map<string, BuildDescriptor>();
  const manualDescriptorNames = new Set<string>();
  let productionBuild = false;
  let rootDir = process.cwd();
  let resolvedRuntimePkg = options.runtimePackage ?? "@inupedia/spotlight-client/core";

  const resolveProjectId = () =>
    options.projectId?.trim() || inferProjectIdFromPackageJson(rootDir);
  const resolveBuildId = (mode = "development") =>
    options.frontendBuildId?.trim() ||
    process.env.VITE_BUILD_SHA?.trim() ||
    mode;

  return {
    name: "spotlight-client-tools",
    enforce: "pre",
    config(userConfig, env) {
      const candidateRoot = userConfig.root
        ? resolve(userConfig.root)
        : process.cwd();
      const pid = options.projectId?.trim() || inferProjectIdFromPackageJson(candidateRoot);
      const bid =
        options.frontendBuildId?.trim() ||
        process.env.VITE_BUILD_SHA?.trim() ||
        env.mode ||
        "development";
      const existingDefine = userConfig.define ?? {};
      return {
        define: {
          ...("__SPOTLIGHT_DEFAULT_PROJECT_ID__" in existingDefine
            ? {}
            : { __SPOTLIGHT_DEFAULT_PROJECT_ID__: JSON.stringify(pid) }),
          ...("__SPOTLIGHT_DEFAULT_BUILD_ID__" in existingDefine
            ? {}
            : { __SPOTLIGHT_DEFAULT_BUILD_ID__: JSON.stringify(bid) }),
        },
      };
    },
    configResolved(config) {
      rootDir = config.root || process.cwd();
      resolvedRuntimePkg = resolvePublicRuntimePackage(
        rootDir,
        options.runtimePackage,
      );
      productionBuild =
        config.command === "build" && config.mode === "production";
    },
    resolveId(id) {
      if (
        id === VIRTUAL_CATALOG_ID ||
        id === VIRTUAL_ACTIONS_ID ||
        id === VIRTUAL_MANIFEST_ID
      ) {
        return RESOLVED_VIRTUAL_CATALOG_ID;
      }
      if (id === VIRTUAL_RESOURCES_ID) {
        return RESOLVED_VIRTUAL_RESOURCES_ID;
      }
      if (id === VIRTUAL_SKILLS_ID) {
        return RESOLVED_VIRTUAL_SKILLS_ID;
      }
      return null;
    },
    load(id) {
      if (id === RESOLVED_VIRTUAL_RESOURCES_ID) {
        return `export const spotlightDiscoveredResources = [];\nexport default spotlightDiscoveredResources;\n`;
      }
      if (id === RESOLVED_VIRTUAL_SKILLS_ID) {
        const compiled = compileProjectSkills({
          projectRoot: rootDir,
          skillRoots: options.skillRoots,
          knownToolNames:
            descriptors.size > 0 ? new Set(descriptors.keys()) : undefined,
        });
        return emitPrecompiledSkillsModule(compiled);
      }
      if (id !== RESOLVED_VIRTUAL_CATALOG_ID) return null;

      const lines: string[] = [
        `import { getAutoDiscoveredTools, registerLazyAutoDiscoveredTool, invokeRegisteredAutoDiscoveredTool } from ${JSON.stringify(resolvedRuntimePkg)};`,
      ];

      // 1. Optional build-time auto-discovered L2 Store & Service catalog (lazy dynamic imports!)
      if (autoDiscover) {
        const autoCatalog = discoverVirtualAutoCatalog({
          projectRoot: rootDir,
          exclude: options.exclude,
          overrides: options.overrides,
        });
        for (const entry of autoCatalog.entries) {
          if (!manualDescriptorNames.has(entry.descriptor.name)) {
            descriptors.set(
              entry.descriptor.name,
              entry.descriptor as unknown as BuildDescriptor,
            );
          }
          const callArgs = entry.passRawObject
            ? `input`
            : entry.paramNames
                .map((p) => `(input && typeof input === "object" ? input[${JSON.stringify(p)}] : undefined)`)
                .join(", ");
          const targetExpr =
            entry.sourceKind === "store" && entry.storeExportName
              ? `mod[${JSON.stringify(entry.storeExportName)}]()[${JSON.stringify(entry.exportName)}](${callArgs})`
              : `mod[${JSON.stringify(entry.exportName)}](${callArgs})`;
          lines.push(
            `registerLazyAutoDiscoveredTool(${JSON.stringify(entry.descriptor)}, async (input) => { const mod = await import(${JSON.stringify(entry.moduleAbsPath)}); return ${targetExpr}; }, { priority: "auto" });`,
          );
        }
      }

      // 2. Annotated `src/**` modules (lazy dynamic imports by default so host route/GIS splitting stays intact!)
      const { configRoots, annotatedSrcFiles } = scanSpotlightAnnotatedModulesSplit(rootDir);
      for (const file of annotatedSrcFiles) {
        if (!lazyModules) {
          lines.push(`import ${JSON.stringify(file)};`);
          continue;
        }
        let source = "";
        try {
          source = readFileSync(file, "utf8");
        } catch {
          continue;
        }
        const extracted: Array<{
          desc: BuildDescriptor;
          autoGlobal: boolean;
          hasRuntimeGuard: boolean;
        }> = [];
        transformSpotlightClientTools(
          source,
          file,
          (desc, info) => {
            extracted.push({
              desc,
              autoGlobal: info?.autoGlobal === true,
              hasRuntimeGuard: info?.hasRuntimeGuard === true,
            });
          },
          { aliases: options.aliases },
        );
        for (const item of extracted) {
          manualDescriptorNames.add(item.desc.name);
          descriptors.set(item.desc.name, item.desc);
        }
        const globalItems = extracted.filter((x) => x.autoGlobal);
        if (extracted.length === 0) {
          lines.push(`import ${JSON.stringify(file)};`);
          continue;
        }
        if (globalItems.length === 0) {
          // File only contains scoped `useSpotlight` / `useSpotlightResource` composables;
          // descriptors are recorded for manifest pinning, while runtime registration happens on mount!
          continue;
        }
        if (globalItems.some((x) => x.hasRuntimeGuard)) {
          lines.push(`import ${JSON.stringify(file)};`);
          continue;
        }
        let lazyIdx = 0;
        for (const { desc } of globalItems) {
          lazyIdx += 1;
          const refVar = `__slLazy_${lazyIdx}_${desc.name.replace(/[^a-zA-Z0-9_]/gu, "_")}`;
          lines.push(
            `const ${refVar} = registerLazyAutoDiscoveredTool(${JSON.stringify(desc)}, async (input, ctx) => { await import(${JSON.stringify(file)}); return invokeRegisteredAutoDiscoveredTool(${JSON.stringify(desc.name)}, input, ctx, ${refVar}); }, { priority: "manual" });`,
          );
        }
      }

      // 3. Explicit root `spotlight.generated.*` and `spotlight.config.*` overrides load last so manual overrides win!
      for (const cfgFile of configRoots) {
        lines.push(`import ${JSON.stringify(cfgFile)};`);
      }

      lines.push(
        `export const spotlightDiscoveredTools = getAutoDiscoveredTools();`,
        `export default spotlightDiscoveredTools;`,
      );
      return `${lines.join("\n")}\n`;
    },
    handleHotUpdate(ctx) {
      const clean = ctx.file.replace(/\\/gu, "/");
      if (clean.includes("/node_modules/")) {
        return;
      }
      if (clean.endsWith("/SKILL.md") || clean.endsWith("SKILL.md")) {
        const skillMod = ctx.server.moduleGraph.getModuleById(
          RESOLVED_VIRTUAL_SKILLS_ID,
        );
        if (skillMod) {
          ctx.server.moduleGraph.invalidateModule(skillMod);
        }
        return;
      }
      if (!/\.(?:[cm]?[jt]sx?|vue)$/u.test(clean)) {
        return;
      }
      const mod = ctx.server.moduleGraph.getModuleById(
        RESOLVED_VIRTUAL_CATALOG_ID,
      );
      if (mod) {
        ctx.server.moduleGraph.invalidateModule(mod);
      }
    },
    transform(code, id) {
      if (!shouldInclude(id, include)) return null;

      let workingCode = code;
      let injectedCatalogImport = false;
      if (
        autoInjectCatalog &&
        (/\bcreateSpotlight\s*\(/u.test(workingCode) ||
          /\bmountSpotlight\s*\(/u.test(workingCode) ||
          /<\s*SpotlightProvider\b/u.test(workingCode)) &&
        !workingCode.includes(VIRTUAL_CATALOG_ID) &&
        !workingCode.includes(VIRTUAL_MANIFEST_ID) &&
        !workingCode.includes(VIRTUAL_ACTIONS_ID)
      ) {
        workingCode = `import "${VIRTUAL_CATALOG_ID}";\n${workingCode}`;
        injectedCatalogImport = true;
      }

      const transformed = transformSpotlightClientTools(
        workingCode,
        id,
        (descriptor) => {
          manualDescriptorNames.add(descriptor.name);
          descriptors.set(descriptor.name, descriptor);
        },
        { aliases: options.aliases, runtimeImportSource: resolvedRuntimePkg },
      );

      if (transformed) return transformed;
      if (injectedCatalogImport) {
        const magic = new MagicString(code);
        magic.prepend(`import "${VIRTUAL_CATALOG_ID}";\n`);
        return {
          code: magic.toString(),
          map: magic.generateMap({ hires: true }),
        };
      }
      return null;
    },
    generateBundle() {
      if (!productionBuild || descriptors.size === 0) return;
      const unsupported = [...descriptors.values()]
        .filter(
          (descriptor) =>
            descriptor.tier === "mutate" &&
            descriptor.requiresConfirmation !== true,
        )
        .map((descriptor) => descriptor.name);
      if (unsupported.length > 0) {
        throw new Error(
          `spotlight: "mutate" tier tools must set requiresConfirmation: true: ${unsupported.join(", ")}.`,
        );
      }
      const projectId = resolveProjectId();
      const frontendBuildId = resolveBuildId("production");
      const unsigned = {
        protocolVersion: "spotlight.capabilities/1" as const,
        projectId,
        frontendBuildId,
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

/**
 * Primary zero-config Spotlight 1.1 Vite plugin (`import spotlight from "@inupedia/spotlight/vite"`).
 * Enables build-time virtual catalog (`virtual:spotlight/catalog`), lazy dynamic `import()` separation,
 * automatic catalog loading on `createSpotlight(...)`, and dev HMR out of the box.
 */
export function spotlight(options: SpotlightClientToolsOptions = {}): Plugin {
  const { autoDiscover, autoInjectCatalog } = resolveDiscoverySettings(options, {
    autoDiscover: true,
    autoInjectCatalog: true,
  });
  return spotlightClientTools({
    ...options,
    discovery: undefined,
    autoDiscover,
    autoInjectCatalog,
    lazyModules: options.lazyModules ?? true,
  });
}

export default spotlight;
