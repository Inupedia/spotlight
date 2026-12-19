import cors from "@fastify/cors";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import type {
  SpotlightAdminRole,
  SpotlightProjectConfigPayloadV1,
} from "@inupedia/spotlight-protocol";
import { verifyScopedJwtHs256 } from "./auth.js";
import {
  SpotlightProjectRegistry,
  type AdminActor,
} from "./admin/projectRegistry.js";
import { renderSpotlightAdminHtml } from "./admin/adminUiPage.js";
import { buildServer, type BuildServerOptions } from "./server.js";

export interface MultiProjectEntry {
  projectId: string;
  serverOptions: BuildServerOptions;
  initialConfig?: SpotlightProjectConfigPayloadV1;
}

export interface BuildMultiProjectServerOptions {
  environmentId: string;
  adminJwtSecret?: string;
  adminTokens?: Record<string, AdminActor>;
  allowedProviderRefs?: readonly string[];
  projects: readonly MultiProjectEntry[];
  corsOrigin?: string | string[];
}

function resolveAdminActor(
  request: FastifyRequest,
  options: BuildMultiProjectServerOptions,
): AdminActor | null {
  const auth = request.headers.authorization;
  const token =
    typeof auth === "string" && auth.startsWith("Bearer ")
      ? auth.slice(7).trim()
      : undefined;
  if (!token) return null;
  if (options.adminTokens?.[token]) {
    return options.adminTokens[token]!;
  }
  if (options.adminJwtSecret) {
    const claims = verifyScopedJwtHs256(token, options.adminJwtSecret);
    if (claims) {
      const roles = (claims.roles ?? []).filter((r): r is SpotlightAdminRole =>
        ["viewer", "editor", "publisher", "auditor"].includes(r),
      );
      if (roles.length > 0) {
        return {
          subjectId: claims.subjectId ?? claims.sub ?? "admin",
          roles,
        };
      }
    }
  }
  return null;
}

/**
 * Multi-project gateway + isolated per-project runtime + Admin API + Admin UI (T15 / T17 / T19).
 * - Each project mounts its own isolated Fastify sub-app at `/projects/:projectId/*`
 * - Failure to initialize one project never crashes sibling projects
 * - Admin API & `/admin` UI use separate role-based admin authorization
 */
export async function buildMultiProjectServer(
  options: BuildMultiProjectServerOptions,
): Promise<{
  app: FastifyInstance;
  registry: SpotlightProjectRegistry;
  failedProjects: Array<{ projectId: string; error: string }>;
}> {
  const app = Fastify({ logger: false, bodyLimit: 12 * 1024 * 1024 });
  await app.register(cors, {
    origin: options.corsOrigin ?? "*",
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-Spotlight-Api-Key",
      "X-Spotlight-Environment",
      "Last-Event-ID",
    ],
  });

  const registry = new SpotlightProjectRegistry({
    environmentId: options.environmentId,
    allowedProviderRefs: options.allowedProviderRefs,
  });

  const subApps = new Map<string, FastifyInstance>();
  const failedProjects: Array<{ projectId: string; error: string }> = [];

  for (const entry of options.projects) {
    try {
      const initialPayload: SpotlightProjectConfigPayloadV1 =
        entry.initialConfig ?? {
          projectId: entry.projectId,
          displayName: entry.projectId,
          tenantId: "default",
          environmentId: options.environmentId,
          enabled: true,
        };
      registry.createProject(
        { subjectId: "system", roles: ["publisher"] },
        initialPayload,
        "Bootstrap project pack",
      );
      const subApp = await buildServer({
        ...entry.serverOptions,
        projectId: entry.projectId,
        environmentId: options.environmentId,
        getActiveProjectConfig: () => registry.getActiveConfig(entry.projectId),
      });
      await subApp.ready();
      subApps.set(entry.projectId, subApp);
    } catch (error) {
      failedProjects.push({
        projectId: entry.projectId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Standalone Admin UI page (T19)
  app.get("/admin", async (_req, reply) => {
    return reply
      .header("Content-Type", "text/html; charset=utf-8")
      .header("Cache-Control", "no-store")
      .send(renderSpotlightAdminHtml(options.environmentId));
  });

  const requireAdmin = (request: FastifyRequest): AdminActor => {
    const reqEnv = request.headers["x-spotlight-environment"];
    if (
      typeof reqEnv === "string" &&
      reqEnv.trim() &&
      reqEnv.trim() !== options.environmentId
    ) {
      const err = new Error(
        `PROJECT_ENV_MISMATCH: header environment "${reqEnv}" does not match "${options.environmentId}"`,
      );
      (err as any).statusCode = 403;
      (err as any).code = "PROJECT_ENV_MISMATCH";
      throw err;
    }
    const actor = resolveAdminActor(request, options);
    if (!actor) {
      const err = new Error("Admin authentication required");
      (err as any).statusCode = 401;
      (err as any).code = "UNAUTHORIZED";
      throw err;
    }
    return actor;
  };

  app.setErrorHandler((err: any, _request, reply) => {
    const status = typeof err?.statusCode === "number" ? err.statusCode : 500;
    return reply.status(status).send({
      error: {
        code: err?.code ?? "INTERNAL_ERROR",
        message: err?.message ?? String(err),
        ...(err?.details ? { details: err.details } : {}),
      },
    });
  });

  // Admin API routes (T17)
  app.get("/admin/v1/projects", async (request) => {
    const actor = requireAdmin(request);
    return {
      environmentId: options.environmentId,
      projects: registry.listProjects(actor),
      failedProjects,
    };
  });

  app.post<{ Body: { payload: SpotlightProjectConfigPayloadV1; reason?: string } }>(
    "/admin/v1/projects",
    async (request, reply) => {
      const actor = requireAdmin(request);
      const rev = registry.createProject(
        actor,
        request.body.payload,
        request.body.reason,
      );
      return reply.status(201).send({ revision: rev });
    },
  );

  app.get<{ Params: { projectId: string } }>(
    "/admin/v1/projects/:projectId",
    async (request) => {
      const actor = requireAdmin(request);
      return registry.getProjectDetail(actor, request.params.projectId);
    },
  );

  app.post<{
    Params: { projectId: string };
    Body: {
      baseRevision: number;
      patch: Partial<SpotlightProjectConfigPayloadV1>;
      reason?: string;
    };
  }>("/admin/v1/projects/:projectId/draft", async (request) => {
    const actor = requireAdmin(request);
    return registry.updateDraft(actor, request.params.projectId, request.body);
  });

  app.post<{
    Params: { projectId: string };
    Body?: Partial<SpotlightProjectConfigPayloadV1>;
  }>("/admin/v1/projects/:projectId/validate", async (request) => {
    const actor = requireAdmin(request);
    return registry.validateDraft(
      actor,
      request.params.projectId,
      request.body && Object.keys(request.body).length > 0
        ? request.body
        : undefined,
    );
  });

  app.post<{
    Params: { projectId: string };
    Body?: { context?: Record<string, unknown> };
  }>("/admin/v1/projects/:projectId/preview", async (request) => {
    const actor = requireAdmin(request);
    return registry.previewDraft(
      actor,
      request.params.projectId,
      request.body?.context ?? {},
    );
  });

  app.post<{
    Params: { projectId: string };
    Body: { baseRevision: number; reason?: string };
  }>("/admin/v1/projects/:projectId/publish", async (request) => {
    const actor = requireAdmin(request);
    const rev = registry.publish(actor, request.params.projectId, {
      baseRevision: request.body.baseRevision,
      reason: request.body.reason ?? "Publish",
    });
    return { revision: rev };
  });

  app.post<{
    Params: { projectId: string };
    Body: { baseRevision: number; targetRevision: number; reason?: string };
  }>("/admin/v1/projects/:projectId/rollback", async (request) => {
    const actor = requireAdmin(request);
    const rev = registry.rollback(actor, request.params.projectId, {
      baseRevision: request.body.baseRevision,
      targetRevision: request.body.targetRevision,
      reason: request.body.reason ?? "Rollback",
    });
    return { revision: rev };
  });

  app.post<{
    Params: { projectId: string };
    Body: { toolName: string; reason?: string };
  }>("/admin/v1/projects/:projectId/emergency-disable", async (request) => {
    const actor = requireAdmin(request);
    const rev = registry.emergencyDisableTool(
      actor,
      request.params.projectId,
      request.body.toolName,
      request.body.reason ?? "Emergency disable",
    );
    return { revision: rev };
  });

  app.post<{ Params: { projectId: string }; Body?: { reason?: string } }>(
    "/admin/v1/projects/:projectId/disable",
    async (request) => {
      const actor = requireAdmin(request);
      return {
        revision: registry.setProjectEnabled(
          actor,
          request.params.projectId,
          false,
          request.body?.reason ?? "Disable project",
        ),
      };
    },
  );

  app.post<{ Params: { projectId: string }; Body?: { reason?: string } }>(
    "/admin/v1/projects/:projectId/enable",
    async (request) => {
      const actor = requireAdmin(request);
      return {
        revision: registry.setProjectEnabled(
          actor,
          request.params.projectId,
          true,
          request.body?.reason ?? "Enable project",
        ),
      };
    },
  );

  app.get<{ Params: { projectId: string } }>(
    "/admin/v1/projects/:projectId/audit",
    async (request) => {
      const actor = requireAdmin(request);
      return { entries: registry.listAudit(actor, request.params.projectId) };
    },
  );

  // Per-project isolated runtime gateway: `/projects/:projectId/v1/*` (T15)
  app.all<{ Params: { projectId: string; "*": string } }>(
    "/projects/:projectId/*",
    async (request, reply) => {
      const projectId = request.params.projectId;
      const subApp = subApps.get(projectId);
      const activeCfg = registry.getActiveConfig(projectId);
      if (!subApp || !activeCfg) {
        return reply.status(404).send({
          error: {
            code: "PROJECT_NOT_FOUND",
            message: `Project "${projectId}" is not loaded`,
          },
        });
      }
      if (!activeCfg.payload.enabled) {
        return reply.status(503).send({
          error: {
            code: "PROJECT_DISABLED",
            message: `Project "${projectId}" is currently disabled`,
          },
        });
      }
      const reqEnv = request.headers["x-spotlight-environment"];
      if (
        typeof reqEnv === "string" &&
        reqEnv.trim() &&
        reqEnv.trim() !== options.environmentId
      ) {
        return reply.status(403).send({
          error: {
            code: "PROJECT_ENV_MISMATCH",
            message: `Environment "${reqEnv}" does not match server "${options.environmentId}"`,
          },
        });
      }

      const suffix = `/${request.params["*"] ?? ""}`;
      const queryIndex = request.url.indexOf("?");
      const queryStr = queryIndex >= 0 ? request.url.slice(queryIndex) : "";
      const injected = await subApp.inject({
        method: request.method as any,
        url: `${suffix}${queryStr}`,
        headers: request.headers as Record<string, string>,
        payload:
          request.body !== undefined ? (request.body as any) : undefined,
      });

      for (const [k, v] of Object.entries(injected.headers)) {
        if (v !== undefined && k.toLowerCase() !== "transfer-encoding") {
          reply.header(k, v);
        }
      }
      return reply.status(injected.statusCode).send(injected.rawPayload);
    },
  );

  app.addHook("onClose", async () => {
    for (const sub of subApps.values()) {
      await sub.close();
    }
  });

  return { app, registry, failedProjects };
}
