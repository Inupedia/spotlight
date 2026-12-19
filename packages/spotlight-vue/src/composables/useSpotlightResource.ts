import { isRef, type Ref } from "vue";
import {
  defineTool,
  paramsSpecToJsonSchema,
  type ClientTool,
  type SpotlightParamSpec,
} from "@inupedia/spotlight-client";
import { useSpotlight, type UseSpotlightOptions } from "./useSpotlight.js";

export interface UseSpotlightResourceAction<TItem, TExtra = Record<string, unknown>> {
  /** Custom tool name override (defaults to `${namespace}_${actionKey}`). */
  toolName?: string;
  description: string;
  /** Optional extra parameters alongside `query`. */
  params?: Record<string, SpotlightParamSpec>;
  /** Optional confirmation gate for mutating resource actions. */
  confirm?: boolean;
  /** Optional authorization re-check invoked right before execution on the resolved item. */
  authorize?: (item: TItem, input: TExtra & { query: string }) => boolean | Promise<boolean>;
  handler: (item: TItem, input: TExtra & { query: string }) => unknown | Promise<unknown>;
}

export interface UseSpotlightResourceOptions<TItem> extends UseSpotlightOptions {
  description: string;
  /** Property key or extractor for stable item ID (defaults to `"id"`). */
  key?: keyof TItem | ((item: TItem) => string);
  /** Property key or extractor for human-readable item name (defaults to `"name"`). */
  label?: keyof TItem | ((item: TItem) => string);
  /** Optional property key or extractor for alias strings (defaults to `"aliases"`). */
  aliases?: keyof TItem | ((item: TItem) => readonly string[]);
  /** Optional availability predicate (e.g. `(cam) => cam.isAvailable`). */
  available?: (item: TItem) => boolean;
  /** Optional provider-level authorization predicate checked before any action runs. */
  authorize?: (item: TItem, actionKey: string) => boolean | Promise<boolean>;
  actions?: Record<string, UseSpotlightResourceAction<TItem, any>>;
}

function normalizeSearchToken(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[\s\-_#()（）【】[\]·.,，。:：/\\]+/gu, "");
}

function extractString(item: unknown, spec: unknown, fallbackKey: string): string {
  if (typeof spec === "function") {
    return String((spec as (v: unknown) => unknown)(item) ?? "").trim();
  }
  const key = typeof spec === "string" ? spec : fallbackKey;
  if (item && typeof item === "object" && key in (item as Record<string, unknown>)) {
    return String((item as Record<string, unknown>)[key] ?? "").trim();
  }
  return "";
}

function extractAliases(item: unknown, spec: unknown): string[] {
  if (typeof spec === "function") {
    const res = (spec as (v: unknown) => unknown)(item);
    return Array.isArray(res) ? res.map((v) => String(v).trim()).filter(Boolean) : [];
  }
  const key = typeof spec === "string" ? spec : "aliases";
  if (item && typeof item === "object" && key in (item as Record<string, unknown>)) {
    const raw = (item as Record<string, unknown>)[key];
    if (Array.isArray(raw)) {
      return raw.map((v) => String(v).trim()).filter(Boolean);
    }
  }
  return [];
}

function scoreCandidate(
  query: string,
  candidate: { id: string; name: string; aliases: string[] },
): number {
  const q = normalizeSearchToken(query);
  if (!q) return 1;
  const idNorm = normalizeSearchToken(candidate.id);
  const nameNorm = normalizeSearchToken(candidate.name);
  const aliasNorms = candidate.aliases.map(normalizeSearchToken).filter(Boolean);

  if (idNorm === q || nameNorm === q) return 100;
  if (aliasNorms.includes(q)) return 95;
  if (nameNorm.includes(q)) return 80;
  if (aliasNorms.some((a) => a.includes(q))) return 75;
  if (q.includes(nameNorm) && nameNorm.length >= 2) return 65;
  return 0;
}

/**
 * Bind an existing reactive array, Ref, Pinia store getter, or async loader
 * directly as a searchable & actionable Spotlight resource in ~10 lines.
 *
 * When a user query matches multiple candidates ambiguously, action tools return
 * structured `RESOURCE_AMBIGUOUS` candidates so DSH automatically invokes
 * `ask_user_question` for user selection.
 */
export function useSpotlightResource<TItem>(
  namespace: string,
  source:
    | readonly TItem[]
    | Ref<readonly TItem[]>
    | (() => readonly TItem[] | Promise<readonly TItem[]>),
  options: UseSpotlightResourceOptions<TItem>,
): () => void {
  const safeNs = namespace.trim().replace(/[^a-zA-Z0-9_-]/gu, "_") || "resource";

  const readItems = async (): Promise<
    Array<{
      raw: TItem;
      id: string;
      name: string;
      aliases: string[];
      available: boolean;
    }>
  > => {
    const list =
      typeof source === "function"
        ? await source()
        : isRef(source)
          ? source.value
          : source;
    return (list ?? [])
      .map((raw) => {
        const id = extractString(raw, options.key, "id");
        const name = extractString(raw, options.label, "name") || id;
        const aliases = extractAliases(raw, options.aliases);
        const available = options.available ? Boolean(options.available(raw)) : true;
        return { raw, id, name, aliases, available };
      })
      .filter((entry) => Boolean(entry.id || entry.name));
  };

  const tools: ClientTool<any, any>[] = [];

  tools.push(
    defineTool({
      name: `${safeNs}_search`,
      description: `检索${options.description}（支持关键词模糊匹配与可用状态查看）。`,
      namespace: safeNs,
      tier: "query",
      sideEffect: "none",
      replayPolicy: "safe",
      resource: { namespace: safeNs, operation: "search", inputKey: "query" },
      schema: {
        input: {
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
      },
      handler: async (input: {
        query?: string;
        onlyAvailable?: boolean;
        limit?: number;
      }) => {
        const all = await readItems();
        const filtered = input?.onlyAvailable
          ? all.filter((item) => item.available)
          : all;
        const q = input?.query?.trim() ?? "";
        const limit = Math.min(Math.max(Number(input?.limit) || 15, 1), 50);
        const ranked = q
          ? filtered
              .map((item) => ({ item, score: scoreCandidate(q, item) }))
              .filter((entry) => entry.score > 0)
              .sort((a, b) => b.score - a.score)
              .map((entry) => entry.item)
          : filtered;
        return {
          total: ranked.length,
          availableTotal: ranked.filter((item) => item.available).length,
          items: ranked.slice(0, limit).map((item) => ({
            id: item.id,
            name: item.name,
            ...(item.aliases.length > 0 ? { aliases: item.aliases } : {}),
            status: item.available ? "available" : "unavailable",
          })),
        };
      },
    }),
  );

  for (const [actionKey, action] of Object.entries(options.actions ?? {})) {
    const toolName = action.toolName?.trim() || `${safeNs}_${actionKey}`;
    const extraSchema = paramsSpecToJsonSchema(action.params);
    const extraProps =
      (extraSchema.properties as Record<string, unknown> | undefined) ?? {};
    const extraReq = Array.isArray(extraSchema.required)
      ? (extraSchema.required as string[])
      : [];

    const confirm = action.confirm === true;
    tools.push(
      defineTool({
        name: toolName,
        description: action.description,
        namespace: safeNs,
        tier: confirm ? "mutate" : "navigate",
        sideEffect: confirm ? "external" : "ui",
        replayPolicy: confirm ? "never" : "safe",
        riskLevel: confirm ? "high" : "low",
        requiresConfirmation: confirm,
        resource: {
          namespace: safeNs,
          operation: "action",
          action: actionKey,
          inputKey: "query",
        },
        schema: {
          input: {
            type: "object",
            properties: {
              query: {
                type: "string",
                description: `目标${options.description}的精确 ID、名称或关键词`,
              },
              ...extraProps,
            },
            required: Array.from(new Set(["query", ...extraReq])),
            additionalProperties: false,
          },
        },
        handler: async (input: Record<string, unknown> & { query: string }) => {
          const q = String(input?.query ?? "").trim();
          const all = await readItems();
          const ranked = all
            .map((item) => ({ item, score: scoreCandidate(q, item) }))
            .filter((entry) => entry.score > 0)
            .sort((a, b) => b.score - a.score);

          if (ranked.length === 0) {
            return {
              ok: false,
              code: "RESOURCE_NOT_FOUND",
              message: `未找到与“${q}”匹配的${options.description}，可先调用 ${safeNs}_search 查看可用清单。`,
            };
          }

          const bestScore = ranked[0]!.score;
          const topTies = ranked.filter((entry) => entry.score === bestScore);
          if (topTies.length > 1) {
            return {
              ok: false,
              code: "RESOURCE_AMBIGUOUS",
              message: `“${q}”匹配到 ${topTies.length} 个候选${options.description}，请调用 ask_user_question 让用户选择具体项后再用其精确名称或 ID 调用 ${toolName}。`,
              candidates: topTies.slice(0, 6).map(({ item }) => ({
                id: item.id,
                name: item.name,
                ...(item.aliases.length > 0
                  ? { aliases: item.aliases.slice(0, 3) }
                  : {}),
                status: item.available ? "available" : "unavailable",
              })),
            };
          }

          // Re-resolve by stable ID before execution to catch deletions/mutations
          const latestAll = await readItems();
          const chosen =
            latestAll.find((item) => item.id === ranked[0]!.item.id) ?? null;
          if (!chosen) {
            return {
              ok: false,
              code: "RESOURCE_NOT_FOUND",
              message: `目标${options.description}（${ranked[0]!.item.name}）已不存在或已被移除。`,
            };
          }
          if (!chosen.available) {
            return {
              ok: false,
              code: "RESOURCE_UNAVAILABLE",
              message: `“${chosen.name}”当前处于不可用/未接入状态。`,
              id: chosen.id,
              name: chosen.name,
            };
          }
          if (
            (options.authorize &&
              !(await options.authorize(chosen.raw, actionKey))) ||
            (action.authorize && !(await action.authorize(chosen.raw, input)))
          ) {
            return {
              ok: false,
              code: "RESOURCE_FORBIDDEN",
              message: `当前账号无权对“${chosen.name}”执行此操作。`,
              id: chosen.id,
              name: chosen.name,
            };
          }

          const output = await action.handler(chosen.raw, input);
          return output ?? { ok: true, id: chosen.id, name: chosen.name };
        },
      }),
    );
  }

  return useSpotlight(tools, {
    enabled: options.enabled,
    requiresReady: options.requiresReady,
    scope: options.scope,
    effects: options.effects,
  });
}
