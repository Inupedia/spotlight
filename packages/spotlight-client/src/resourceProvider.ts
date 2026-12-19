import type {
  JsonSchemaV1,
  SpotlightResourceRef,
  SpotlightResourceSearchInput,
  SpotlightResourceSearchResult,
  SpotlightSkill,
} from "@inupedia/spotlight-protocol";
import {
  defineTool,
  type ClientTool,
  type ClientToolExecutionContext,
} from "./clientTool.js";

export interface SpotlightResourceAction<
  TResource extends SpotlightResourceRef,
  TParams extends Record<string, unknown> = Record<string, unknown>,
> {
  /** Public Tool name. Defaults to `${namespace}_${action}`. */
  toolName?: string;
  description: string;
  /** Optional extra business parameters merged alongside `query`. */
  inputSchema?: {
    properties?: Record<string, JsonSchemaV1>;
    required?: string[];
  };
  /** Optional precondition hook executed automatically before the action runs. */
  ensure?: () => void | Promise<void>;
  /** Optional permission re-check invoked right before action execution on the resolved item. */
  authorize?: (resource: TResource, params: TParams) => boolean | Promise<boolean>;
  /** Require user confirmation before running this resource action (for mutating actions). */
  confirm?: boolean;
  requiresConfirmation?: boolean;
  handler: (
    resource: TResource,
    params: TParams,
    ctx?: ClientToolExecutionContext,
  ) => unknown | Promise<unknown>;
  tier?: "observe" | "query" | "navigate" | "mutate";
}

export interface SpotlightResourceProviderOptions<
  TResource extends SpotlightResourceRef,
> {
  namespace: string;
  description: string;
  search(
    input: SpotlightResourceSearchInput,
  ): Promise<SpotlightResourceSearchResult<TResource>>;
  get?(id: string): Promise<TResource | null>;
  /** Optional availability check (e.g. `product => product.inStock`); unavailable items are blocked before action execution. */
  available?: (resource: TResource) => boolean;
  /** Optional provider-level permission check re-evaluated on every action execution. */
  authorize?: (resource: TResource, action: string) => boolean | Promise<boolean>;
  actions?: Record<string, SpotlightResourceAction<TResource>>;
  /** Defaults to a generated resource Skill. Set false when a richer consumer Skill already exists. */
  skill?:
    | false
    | {
        name?: string;
        displayName?: string;
        description?: string;
        whenToUse?: string;
        capabilityExamples?: string[];
      };
}

export interface SpotlightResourceProvider<
  TResource extends SpotlightResourceRef = SpotlightResourceRef,
> {
  namespace: string;
  description: string;
  tools: ClientTool[];
  skill?: SpotlightSkill;
  search(
    input: SpotlightResourceSearchInput,
  ): Promise<SpotlightResourceSearchResult<TResource>>;
  resolve(query: string): Promise<TResource>;
}

function normalized(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, "");
}

function scoreResource(query: string, resource: SpotlightResourceRef): number {
  const q = normalized(query);
  const candidates = [resource.id, resource.name, ...(resource.aliases ?? [])]
    .map(normalized)
    .filter(Boolean);
  if (candidates.some((candidate) => candidate === q)) return 10_000;
  const contained = candidates
    .filter((candidate) => q.includes(candidate) || candidate.includes(q))
    .map((candidate) => candidate.length);
  return contained.length > 0 ? 1_000 + Math.max(...contained) : 0;
}

function toolSafeNamespace(value: string): string {
  const normalizedValue = value.trim().replace(/[^a-zA-Z0-9_-]/gu, "_");
  if (!normalizedValue) {
    throw new Error("Resource namespace must contain a tool-safe identifier");
  }
  return normalizedValue;
}

export function defineResourceProvider<TResource extends SpotlightResourceRef>(
  options: SpotlightResourceProviderOptions<TResource>,
): SpotlightResourceProvider<TResource> {
  const namespace = toolSafeNamespace(options.namespace);
  const resolve = async (query: string): Promise<TResource> => {
    const direct = options.get ? await options.get(query) : null;
    if (direct) return direct;
    const result = await options.search({ query, limit: 20 });
    const ranked = result.items
      .map((resource) => ({ resource, score: scoreResource(query, resource) }))
      .filter((item) => item.score > 0)
      .sort((left, right) => right.score - left.score);
    const best = ranked[0];
    if (!best) {
      throw new Error(`RESOURCE_NOT_FOUND: ${options.namespace}:${query}`);
    }
    const ties = ranked.filter((item) => item.score === best.score);
    if (new Set(ties.map((item) => item.resource.id)).size > 1) {
      throw new Error(
        `RESOURCE_AMBIGUOUS: ${options.namespace}:${query}; matches ${ties
          .map((item) => item.resource.name)
          .join(", ")}`,
      );
    }
    return best.resource;
  };

  const searchToolName = `${namespace}_search`;
  const searchTool = defineTool({
    name: searchToolName,
    description: `Search ${options.description}. Use this for lists, discovery, status and ambiguous names.`,
    namespace,
    deferLoading: true,
    tier: "query",
    sideEffect: "none",
    replayPolicy: "safe",
    resource: { namespace, operation: "search", inputKey: "query" },
    schema: {
      input: {
        type: "object",
        properties: {
          query: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 100 },
          cursor: { type: "string" },
          filters: { type: "object" },
        },
        additionalProperties: false,
      },
    },
    handler: (input: SpotlightResourceSearchInput) => options.search(input),
  });

  const getToolName = `${namespace}_get`;
  const getTool = options.get
    ? defineTool({
        name: getToolName,
        description: `Get one ${options.description} resource by its stable id.`,
        namespace,
        deferLoading: true,
        tier: "query",
        sideEffect: "none",
        replayPolicy: "safe",
        resource: { namespace, operation: "get", inputKey: "id" },
        schema: {
          input: {
            type: "object",
            properties: { id: { type: "string", minLength: 1 } },
            required: ["id"],
            additionalProperties: false,
          },
        },
        handler: ({ id }: { id: string }) => options.get!(id),
      })
    : null;

  const actionEntries = Object.entries(options.actions ?? {});
  const actionTools = actionEntries.map(([action, definition]) => {
    const toolName = definition.toolName ?? `${namespace}_${action}`;
    const extraProperties = definition.inputSchema?.properties ?? {};
    const extraRequired = definition.inputSchema?.required ?? [];
    const required = Array.from(new Set(["query", ...extraRequired]));
    const confirm =
      definition.confirm === true || definition.requiresConfirmation === true;
    const tier = definition.tier ?? (confirm ? "mutate" : "navigate");
    return defineTool({
      name: toolName,
      description: definition.description,
      namespace,
      tier,
      sideEffect: confirm || tier === "mutate" ? "external" : "ui",
      replayPolicy: confirm || tier === "mutate" ? "never" : "safe",
      riskLevel: confirm || tier === "mutate" ? "high" : "low",
      requiresConfirmation: confirm || tier === "mutate",
      ensure: definition.ensure,
      resource: {
        namespace,
        operation: "action",
        action,
        inputKey: "query",
      },
      schema: {
        input: {
          type: "object",
          properties: {
            query: { type: "string", minLength: 1 },
            ...extraProperties,
          },
          required,
          additionalProperties: false,
        },
      },
      handler: async (
        input: { query: string } & Record<string, unknown>,
        ctx?: ClientToolExecutionContext,
      ) => {
        const { query, ...extra } = input;
        const matched = await resolve(query);
        // Re-resolve by stable ID before execution to catch deletions/mutations
        const fresh = options.get ? await options.get(matched.id) : matched;
        if (!fresh) {
          throw new Error(
            `RESOURCE_NOT_FOUND: ${options.namespace}:${matched.id} was removed before execution`,
          );
        }
        if (
          fresh.status === "offline" ||
          (options.available && !options.available(fresh))
        ) {
          throw new Error(
            `RESOURCE_UNAVAILABLE: ${options.namespace}:${fresh.name} (${fresh.id}) is not available`,
          );
        }
        if (options.authorize && !(await options.authorize(fresh, action))) {
          throw new Error(
            `RESOURCE_FORBIDDEN: access denied for ${options.namespace}:${fresh.id} action "${action}"`,
          );
        }
        if (
          definition.authorize &&
          !(await definition.authorize(fresh, extra))
        ) {
          throw new Error(
            `RESOURCE_FORBIDDEN: access denied for ${options.namespace}:${fresh.id} action "${action}"`,
          );
        }
        if (Object.keys(extraProperties).length === 0 && !ctx) {
          return (definition.handler as (resource: TResource) => unknown)(
            fresh,
          );
        }
        return definition.handler(fresh, extra, ctx);
      },
    });
  });

  const tools = [searchTool, ...(getTool ? [getTool] : []), ...actionTools];
  const toolNames = [
    searchToolName,
    ...(getTool ? [getToolName] : []),
    ...actionEntries.map(
      ([action, definition]) => definition.toolName ?? `${namespace}_${action}`,
    ),
  ];
  const skillOptions = options.skill === false ? null : (options.skill ?? {});
  const skill = skillOptions
    ? {
        name: skillOptions.name ?? `skill.resource.${namespace}`,
        displayName: skillOptions.displayName ?? options.description,
        description:
          skillOptions.description ??
          `Search and operate ${options.description}.`,
        whenToUse:
          skillOptions.whenToUse ??
          `Use when the user asks about ${options.description}.`,
        responseStrategy: "tool_answer" as const,
        allowedTools: toolNames,
        capabilityExamples: skillOptions.capabilityExamples,
        policy: { allowImplicitInvocation: true },
      }
    : undefined;

  return {
    namespace,
    description: options.description,
    tools,
    skill,
    search: options.search,
    resolve,
  };
}

export interface SpotlightCollectionResourceAction<TItem> {
  description: string;
  toolName?: string;
  confirm?: boolean;
  requiresConfirmation?: boolean;
  tier?: "observe" | "query" | "navigate" | "mutate";
  ensure?: () => void | Promise<void>;
  authorize?: (item: TItem) => boolean | Promise<boolean>;
  handler: (item: TItem, ctx?: ClientToolExecutionContext) => unknown | Promise<unknown>;
}

export interface CreateCollectionResourceOptions<TItem> {
  name: string;
  description?: string;
  getItems: () => readonly TItem[];
  key?: keyof TItem | ((item: TItem) => string);
  label?: keyof TItem | ((item: TItem) => string);
  aliases?: keyof TItem | ((item: TItem) => string[] | undefined);
  available?: (item: TItem) => boolean;
  authorize?: (item: TItem, action: string) => boolean | Promise<boolean>;
  actions?: Record<string, SpotlightCollectionResourceAction<TItem>>;
  skill?: SpotlightResourceProviderOptions<SpotlightResourceRef>["skill"];
}

/**
 * Shared local-collection Resource builder used by Vue, React, and Vanilla adapters.
 * Re-resolves by stable ID and re-evaluates `available` / `authorize` right before execution.
 */
export function createCollectionResourceProvider<TItem extends Record<string, unknown>>(
  options: CreateCollectionResourceOptions<TItem>,
): SpotlightResourceProvider<SpotlightResourceRef & { raw: TItem }> {
  const getKey = (item: TItem): string => {
    if (typeof options.key === "function") return String(options.key(item) ?? "");
    if (options.key) return String(item[options.key] ?? "");
    return String(item.id ?? item.key ?? item.code ?? item.name ?? "");
  };
  const getLabel = (item: TItem): string => {
    if (typeof options.label === "function") return String(options.label(item) ?? "");
    if (options.label) return String(item[options.label] ?? "");
    return String(item.label ?? item.title ?? item.name ?? getKey(item));
  };
  const getAliases = (item: TItem): string[] | undefined => {
    if (typeof options.aliases === "function") return options.aliases(item);
    if (options.aliases) {
      const raw = item[options.aliases];
      return Array.isArray(raw) ? raw.map(String) : undefined;
    }
    return Array.isArray(item.aliases) ? item.aliases.map(String) : undefined;
  };
  const toRef = (item: TItem): SpotlightResourceRef & { raw: TItem } => {
    const isAvail = options.available ? options.available(item) : true;
    return {
      namespace: toolSafeNamespace(options.name),
      id: getKey(item),
      name: getLabel(item),
      aliases: getAliases(item),
      status: isAvail ? "online" : "offline",
      raw: item,
    };
  };

  const mappedActions: Record<
    string,
    SpotlightResourceAction<SpotlightResourceRef & { raw: TItem }>
  > = {};
  for (const [actionName, def] of Object.entries(options.actions ?? {})) {
    mappedActions[actionName] = {
      description: def.description,
      toolName: def.toolName,
      confirm: def.confirm,
      requiresConfirmation: def.requiresConfirmation,
      tier: def.tier,
      ensure: def.ensure,
      authorize: def.authorize ? (ref) => def.authorize!(ref.raw) : undefined,
      handler: (ref, _params, ctx) => def.handler(ref.raw, ctx),
    };
  }

  return defineResourceProvider<SpotlightResourceRef & { raw: TItem }>({
    namespace: options.name,
    description: options.description ?? options.name,
    available: options.available ? (ref) => options.available!(ref.raw) : undefined,
    authorize: options.authorize
      ? (ref, action) => options.authorize!(ref.raw, action)
      : undefined,
    skill: options.skill ?? false,
    async get(id) {
      const found = options.getItems().find((item) => getKey(item) === id);
      return found ? toRef(found) : null;
    },
    async search(input) {
      const q = (input.query ?? "").trim().toLowerCase();
      const limit = Math.min(Math.max(1, input.limit ?? 20), 100);
      const refs = options.getItems().map(toRef);
      const filtered = !q
        ? refs
        : refs.filter((ref) => {
            const hay = [ref.id, ref.name, ...(ref.aliases ?? [])]
              .join(" ")
              .toLowerCase();
            return hay.includes(q);
          });
      // Strip raw payload in search response so only minimal ID, name, aliases, status go to LLM
      return {
        items: filtered.slice(0, limit).map(({ raw: _raw, ...minimal }) => ({
          ...minimal,
          raw: _raw,
        })),
        total: filtered.length,
        hasMore: filtered.length > limit,
      };
    },
    actions: mappedActions,
  });
}
