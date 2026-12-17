#!/usr/bin/env node
import {
  createAgentModel,
  createRouterModel,
  fetchAvailableModels,
} from "./model.js";
import { createMemoryRuntime } from "./memory.js";
import { loadProjectPack } from "./project.js";
import { LangChainIntentRouter } from "./router.js";
import { RunManager } from "./runManager.js";
import { buildServer } from "./server.js";
import { SpotlightDurableState } from "./durableState.js";
import { pathToFileURL } from "node:url";

function required(
  env: NodeJS.ProcessEnv,
  name: string,
  fallbackName?: string,
): string {
  const value =
    env[name]?.trim() || (fallbackName ? env[fallbackName]?.trim() : "");
  if (!value)
    throw new Error(
      `${name}${fallbackName ? ` or ${fallbackName}` : ""} is required`,
    );
  return value;
}

export function parseCorsOrigin(value: string | undefined): string | string[] {
  const raw = value?.trim() || "*";
  if (raw === "*") return "*";
  const parts = raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (parts.length === 0) return "*";
  return parts.length === 1 ? parts[0]! : parts;
}

export function resolveModelConfigs(env: NodeJS.ProcessEnv = process.env) {
  const provider =
    env.SPOTLIGHT_LLM_PROVIDER?.trim().toLowerCase() || "siliconflow";
  const providerConfigs = {
    siliconflow: {
      apiKey: "SILICONFLOW_API_KEY",
      baseURL: "SILICONFLOW_API_BASE",
      model: "SILICONFLOW_MODEL",
    },
    qwen: {
      apiKey: "QWEN_API_KEY",
      baseURL: "QWEN_API_BASE",
      model: "QWEN_MODEL",
    },
    deepseek: {
      apiKey: "DEEPSEEK_API_KEY",
      baseURL: "DEEPSEEK_API_BASE",
      model: "DEEPSEEK_MODEL",
      defaultBaseURL: "https://api.deepseek.com",
      defaultModel: "deepseek-flash",
    },
  } as const;
  const selectedProvider =
    providerConfigs[provider as keyof typeof providerConfigs];
  if (!selectedProvider) {
    throw new Error(`Unsupported SPOTLIGHT_LLM_PROVIDER: ${provider}`);
  }
  const modelConfig = {
    apiKey: required(env, "SPOTLIGHT_LLM_API_KEY", selectedProvider.apiKey),
    baseURL:
      env.SPOTLIGHT_LLM_BASE_URL ??
      env[selectedProvider.baseURL] ??
      ("defaultBaseURL" in selectedProvider
        ? selectedProvider.defaultBaseURL
        : undefined),
    model:
      env.SPOTLIGHT_LLM_MODEL ??
      env[selectedProvider.model] ??
      ("defaultModel" in selectedProvider
        ? selectedProvider.defaultModel
        : undefined) ??
      "gpt-4.1-mini",
    routerModel: env.SPOTLIGHT_ROUTER_MODEL,
    timeoutMs: Number(env.SPOTLIGHT_LLM_TIMEOUT_MS ?? 45_000),
  };
  const routerConfig = {
    apiKey: env.SPOTLIGHT_ROUTER_API_KEY?.trim() || modelConfig.apiKey,
    baseURL: env.SPOTLIGHT_ROUTER_BASE_URL ?? modelConfig.baseURL,
    model: env.SPOTLIGHT_ROUTER_MODEL ?? modelConfig.model,
    routerModel: env.SPOTLIGHT_ROUTER_MODEL,
    timeoutMs: Number(env.SPOTLIGHT_ROUTER_TIMEOUT_MS ?? 20_000),
  };
  return { modelConfig, routerConfig };
}

let cachedModelCatalog: {
  models: Awaited<ReturnType<typeof fetchAvailableModels>>;
  expiresAt: number;
} | null = null;

export async function main(): Promise<void> {
  const projectConfigPath = required(process.env, "SPOTLIGHT_PROJECT_CONFIG");
  const project = await loadProjectPack(projectConfigPath);
  const { modelConfig, routerConfig } = resolveModelConfigs();
  const allowedModels = new Set(
    (process.env.SPOTLIGHT_ALLOWED_MODELS ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  );
  const memory = createMemoryRuntime(process.env.SPOTLIGHT_DATABASE_URL);
  await memory.setup();
  const durableState = new SpotlightDurableState(
    process.env.SPOTLIGHT_STATE_DIR?.trim() || ".spotlight/state",
  );
  const softTimeoutMs = Number(
    process.env.SPOTLIGHT_KNOWLEDGE_SOFT_TIMEOUT_MS ?? 0,
  );
  if (Number.isFinite(softTimeoutMs) && softTimeoutMs > 0) {
    project.knowledgeSoftTimeoutMs = softTimeoutMs;
  }
  const manager = new RunManager({
    project,
    model: createAgentModel(modelConfig),
    router: new LangChainIntentRouter(createRouterModel(routerConfig), {
      namedTargetCatalogs: project.namedTargetCatalogs,
    }),
    modelsForRun: (modelId) => {
      const normalizedId = modelId.trim();
      if (!normalizedId || normalizedId.length > 200) {
        throw new Error("Invalid model selection");
      }
      if (
        allowedModels.size > 0 &&
        normalizedId !== modelConfig.model &&
        !allowedModels.has(normalizedId)
      ) {
        throw new Error(`Model is not in SPOTLIGHT_ALLOWED_MODELS: ${normalizedId}`);
      }
      if (
        allowedModels.size === 0 &&
        cachedModelCatalog &&
        normalizedId !== modelConfig.model &&
        !cachedModelCatalog.models.some((entry) => entry.id === normalizedId)
      ) {
        throw new Error(`Model is not available in provider catalog: ${normalizedId}`);
      }
      return {
        model: createAgentModel({ ...modelConfig, model: normalizedId }),
        router: new LangChainIntentRouter(
          createRouterModel({
            ...routerConfig,
            model: routerConfig.routerModel ?? normalizedId,
          }),
          { namedTargetCatalogs: project.namedTargetCatalogs },
        ),
      };
    },
    checkpointer: memory.checkpointer,
    store: memory.store,
    durableState,
    hostActionTimeoutMs: Number(
      process.env.SPOTLIGHT_HOST_ACTION_TIMEOUT_MS ?? 30_000,
    ),
    enforceServerApprovals:
      process.env.SPOTLIGHT_ENFORCE_SERVER_APPROVALS === "true",
  });
  const app = await buildServer({
    runManager: manager,
    projectId: project.projectId,
    apiKeys: (process.env.SPOTLIGHT_API_KEYS ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
    jwtSecret: process.env.SPOTLIGHT_JWT_SECRET?.trim() || undefined,
    requireAuth:
      process.env.NODE_ENV === "production" &&
      process.env.SPOTLIGHT_ALLOW_UNAUTHENTICATED !== "true",
    corsOrigin: parseCorsOrigin(process.env.CORS_ORIGIN),
    uiPrompts: project.uiPrompts,
    modelCatalog: async () => {
      const now = Date.now();
      if (cachedModelCatalog && cachedModelCatalog.expiresAt > now) {
        return cachedModelCatalog.models;
      }
      const models = await fetchAvailableModels(modelConfig);
      cachedModelCatalog = { models, expiresAt: now + 5 * 60_000 };
      return models;
    },
    defaultModel: modelConfig.model,
    videoChannels: project.videoChannels,
    videoStreams: project.videoStreams,
    durableState,
    capabilitySessionTtlMs: Number(
      process.env.SPOTLIGHT_CAPABILITY_SESSION_TTL_MS ?? 24 * 60 * 60_000,
    ),
    projectRoutes: project.registerRoutes,
  });
  await app.listen({
    host: process.env.HOST ?? "0.0.0.0",
    port: Number(process.env.PORT ?? 8787),
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
