import type {
  FrontendToolDescriptorV1,
  JsonSchemaV1,
  ToolReplayPolicyV1,
  ToolRiskLevelV1,
  ToolSideEffectV1,
  ToolTierV1,
} from "@inupedia/spotlight-protocol";
import {
  CLIENT_TOOL_META,
  defineTool,
  type ClientTool,
  type ClientToolEffectOptions,
  type ClientToolExecutionContext,
  type ClientToolSchemaOverride,
} from "./clientTool.js";

export interface SpotlightParamSpec {
  type: "string" | "number" | "integer" | "boolean" | "array" | "object";
  description?: string;
  enum?: readonly (string | number | boolean)[];
  items?: SpotlightParamSpec;
  properties?: Record<string, SpotlightParamSpec>;
  required?: boolean;
  default?: unknown;
}

export function paramsSpecToJsonSchema(
  params?: Record<string, SpotlightParamSpec>,
): JsonSchemaV1 {
  if (!params || Object.keys(params).length === 0) {
    return { type: "object", properties: {}, additionalProperties: false };
  }
  const properties: Record<string, Record<string, unknown>> = {};
  const required: string[] = [];

  for (const [key, spec] of Object.entries(params)) {
    const node: Record<string, unknown> = { type: spec.type };
    if (spec.description) node.description = spec.description;
    if (spec.enum && spec.enum.length > 0) node.enum = [...spec.enum];
    if (spec.default !== undefined) node.default = spec.default;
    if (spec.type === "array" && spec.items) {
      const { required: _req, ...itemRest } = spec.items;
      node.items = itemRest;
    }
    if (spec.type === "object" && spec.properties) {
      const nested = paramsSpecToJsonSchema(spec.properties);
      node.properties = nested.properties;
      if (nested.required) node.required = nested.required;
      node.additionalProperties = false;
    }
    properties[key] = node;
    if (spec.required) required.push(key);
  }

  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}

export interface SpotlightInlineActionDefinition<TInput = any, TOutput = any> {
  description: string;
  /** Concise parameter map (alternative to full JSON Schema). */
  params?: Record<string, SpotlightParamSpec>;
  /** Full JSON Schema override when needed. */
  schema?: ClientToolSchemaOverride;
  handler?: (
    input: TInput,
    ctx?: ClientToolExecutionContext,
  ) => TOutput | Promise<TOutput>;
  /** Alias for `handler` when binding an existing untouched service/store function centrally. */
  fn?: (...args: any[]) => TOutput | Promise<TOutput>;
  /** Shorthand for `requiresConfirmation: true, riskLevel: "high"`. */
  confirm?: boolean;
  requiresConfirmation?: boolean;
  riskLevel?: ToolRiskLevelV1;
  sideEffect?: ToolSideEffectV1;
  replayPolicy?: ToolReplayPolicyV1;
  tier?: ToolTierV1;
  namespace?: string;
  deferLoading?: boolean;
  ensure?: () => void | Promise<void>;
  when?: (uiContext: Record<string, unknown>) => boolean;
  /** Pre-execution readiness requirement(s). */
  requiresReady?: string | string[];
  /** Post-execution readiness wait configuration. */
  effects?: ClientToolEffectOptions;
}

export type SpotlightActionEntry =
  | ClientTool<any, any>
  | SpotlightInlineActionDefinition<any, any>
  | ((...args: any[]) => any);

export function isClientTool(value: unknown): value is ClientTool<any, any> {
  return (
    typeof value === "function" &&
    Boolean((value as unknown as Record<symbol, unknown>)[CLIENT_TOOL_META])
  );
}

export function normalizeActionEntry(
  name: string,
  entry: SpotlightActionEntry,
): ClientTool<any, any> {
  if (isClientTool(entry)) {
    return entry;
  }
  if (typeof entry === "function") {
    return defineTool({
      name,
      description: name,
      schema: {
        input: { type: "object", properties: {}, additionalProperties: false },
      },
      sideEffect: "ui",
      replayPolicy: "safe",
      riskLevel: "low",
      handler: (input) => entry(input),
    });
  }
  const confirm = entry.confirm === true || entry.requiresConfirmation === true;
  const schema: ClientToolSchemaOverride = entry.schema ?? {
    input: paramsSpecToJsonSchema(entry.params),
  };
  const resolvedHandler = entry.handler ?? entry.fn;
  if (typeof resolvedHandler !== "function") {
    throw new Error(
      `Spotlight binding "${name}" must provide a handler or fn function`,
    );
  }
  return defineTool({
    name,
    description: entry.description?.trim() || name,
    schema,
    tier: entry.tier,
    sideEffect: entry.sideEffect ?? (confirm ? "external" : "ui"),
    replayPolicy: entry.replayPolicy ?? (confirm ? "never" : "safe"),
    riskLevel: entry.riskLevel ?? (confirm ? "high" : "low"),
    requiresConfirmation: confirm,
    namespace: entry.namespace,
    deferLoading: entry.deferLoading,
    ensure: entry.ensure,
    when: entry.when,
    requiresReady: entry.requiresReady,
    effects: entry.effects,
    handler: resolvedHandler as (
      input: any,
      ctx?: ClientToolExecutionContext,
    ) => any,
  });
}

export function normalizeActionEntries(
  entries: Record<string, SpotlightActionEntry> | readonly ClientTool[],
): ClientTool<any, any>[] {
  if (Array.isArray(entries)) {
    return [...(entries as readonly ClientTool<any, any>[])];
  }
  const out: ClientTool<any, any>[] = [];
  for (const [name, entry] of Object.entries(
    entries as Record<string, SpotlightActionEntry>,
  )) {
    if (!entry) continue;
    out.push(normalizeActionEntry(name, entry));
  }
  return out;
}

const autoDiscoveredTools = new Map<string, ClientTool<any, any>>();
const autoDiscoveredPriorities = new Map<string, "auto" | "manual">();
const autoDiscoveredListeners = new Set<(tool: ClientTool<any, any>) => void>();

export interface RegisterAutoDiscoveredToolOptions {
  /**
   * Registration precedence:
   * - `"manual"` (default): explicit `@spotlight`, `spotlightExpose`, or `defineSpotlightBindings`
   * - `"auto"`: build-time `virtual:spotlight/catalog` L2 auto-discovered bindings
   * Manual bindings always override auto bindings, while auto bindings never clobber manual ones.
   */
  priority?: "auto" | "manual";
}

/**
 * Runtime hook called by `@spotlight` JSDoc / `spotlightExpose()` Vite transforms
 * so annotated business functions auto-register without manual tool lists.
 */
export function registerAutoDiscoveredTool<TInput = any, TOutput = any>(
  tool: ClientTool<TInput, TOutput>,
  options?: RegisterAutoDiscoveredToolOptions,
): ClientTool<TInput, TOutput> {
  const name = tool[CLIENT_TOOL_META].name;
  const priority = options?.priority ?? "manual";
  const existingPriority = autoDiscoveredPriorities.get(name);
  if (priority === "auto" && existingPriority === "manual") {
    return (autoDiscoveredTools.get(name) as ClientTool<TInput, TOutput>) ?? tool;
  }
  autoDiscoveredTools.set(name, tool);
  autoDiscoveredPriorities.set(name, priority);
  for (const listener of autoDiscoveredListeners) {
    listener(tool);
  }
  return tool;
}

/**
 * Registers a pure metadata descriptor backed by a lazy dynamic `import()` handler.
 * Keeps heavy host modules (GIS, BIM, ECharts, video players, lazy route services)
 * completely out of the startup dependency graph until the tool is actually invoked.
 */
export function registerLazyAutoDiscoveredTool<TInput = any, TOutput = any>(
  descriptor: FrontendToolDescriptorV1,
  lazyLoader: (
    input: TInput,
    ctx?: ClientToolExecutionContext,
  ) => Promise<TOutput> | TOutput,
  options?: RegisterAutoDiscoveredToolOptions,
): ClientTool<TInput, TOutput> {
  let lazyToolRef: ClientTool<TInput, TOutput> | null = null;
  const lazyTool = defineTool<TInput, TOutput>({
    name: descriptor.name,
    version: descriptor.version,
    description: descriptor.description,
    namespace: descriptor.namespace,
    tier: descriptor.tier,
    sideEffect: descriptor.sideEffect,
    replayPolicy: descriptor.replayPolicy,
    riskLevel: descriptor.riskLevel,
    requiresConfirmation: descriptor.requiresConfirmation,
    deferLoading: descriptor.deferLoading,
    schema: {
      input: descriptor.inputSchema,
      ...(descriptor.outputSchema ? { output: descriptor.outputSchema } : {}),
    },
    handler: async (input, ctx) => {
      const current = autoDiscoveredTools.get(descriptor.name);
      if (current && current !== lazyToolRef) {
        return current(input, ctx);
      }
      return lazyLoader(input, ctx);
    },
  });
  lazyToolRef = lazyTool;
  return registerAutoDiscoveredTool(lazyTool, options);
}

/**
 * Invokes an auto-discovered tool after its owning chunk has been dynamically imported.
 */
export async function invokeRegisteredAutoDiscoveredTool<
  TInput = any,
  TOutput = any,
>(
  toolName: string,
  input: TInput,
  ctx?: ClientToolExecutionContext,
  avoidRef?: ClientTool<any, any> | null,
): Promise<TOutput> {
  const registered = autoDiscoveredTools.get(toolName);
  if (!registered || (avoidRef && registered === avoidRef)) {
    throw new Error(
      `Lazy Spotlight module loaded, but tool "${toolName}" did not register a runtime implementation.`,
    );
  }
  return registered(input, ctx);
}

export function getAutoDiscoveredTools(): ClientTool<any, any>[] {
  return [...autoDiscoveredTools.values()];
}

export function onAutoDiscoveredTool(
  listener: (tool: ClientTool<any, any>) => void,
): () => void {
  autoDiscoveredListeners.add(listener);
  return () => {
    autoDiscoveredListeners.delete(listener);
  };
}

export function clearAutoDiscoveredToolsForTests(): void {
  autoDiscoveredTools.clear();
  autoDiscoveredPriorities.clear();
}

/**
 * Expose existing business functions or store actions directly to Spotlight
 * without authoring `defineClientTool` wrapper files.
 *
 * When `@inupedia/spotlight/vite` is enabled, TypeScript parameter types,
 * literal unions, and JSDoc descriptions of referenced functions are extracted
 * automatically at build time.
 */
export function spotlightExpose(
  entries: Record<string, SpotlightActionEntry> | readonly ClientTool<any, any>[],
): ClientTool<any, any>[] {
  const tools = normalizeActionEntries(entries);
  for (const tool of tools) {
    registerAutoDiscoveredTool(tool);
  }
  return tools;
}

/**
 * Centralized zero-business-diff L2 configuration helper (`spotlight.config.ts`).
 *
 * Binds imported service functions, store actions, or inline actions from one
 * centralized file while `@inupedia/spotlight/vite` infers parameter JSON Schemas
 * from the referenced TypeScript functions at compile time without modifying
 * `src/views/`, `src/components/`, `src/stores/`, or `src/services/`.
 */
export function defineSpotlightBindings(
  entries: Record<string, SpotlightActionEntry> | readonly ClientTool<any, any>[],
): ClientTool<any, any>[] {
  return spotlightExpose(entries);
}
