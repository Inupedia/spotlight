import cors from "@fastify/cors";
import Fastify from "fastify";
import type { FastifyReply, FastifyRequest } from "fastify";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type {
  FrontendToolDescriptorV1,
  HostToolProgressRequest,
  HostToolResultRequest,
  SpotlightActiveToolsResyncRequest,
  SpotlightInitializeRequest,
  SpotlightInitializeResponse,
  SpotlightCapabilitySession,
  SpotlightProjectRevisionV1,
  SpotlightSkillRegistration,
  SpotlightThreadStartRequest,
  SpotlightToolApprovalRequest,
  SpotlightTurn,
  SpotlightTurnEvent,
  SpotlightTurnStartRequest,
  SpotlightUserQuestionAnswerRequest,
} from "@inupedia/spotlight-protocol";
import {
  SPOTLIGHT_APP_PROTOCOL_V1,
  deriveToolTier,
} from "@inupedia/spotlight-protocol";
import type { ProjectPack, RunAuthContext } from "./contracts.js";
import type { RunManager } from "./runManager.js";
import type { SpotlightModelCatalogEntry } from "./dsh/openaiCompatAdapter.js";
import { SpotlightLifecycleProjector } from "./lifecycleAdapter.js";
import { SpotlightDurableState } from "./durableState.js";
import type { SpotlightServerRunEvent } from "./runManager.js";
import {
  authenticateRequest,
  SlidingWindowRateLimiter,
  type SpotlightAuthOptions,
} from "./auth.js";
import {
  assertRegisterableClientTools,
  UnsupportedToolTierError,
} from "./safety.js";
import {
  resolveTrustedActiveTools,
  UntrustedDynamicToolError,
} from "./trustedTools.js";
import {
  SpotlightAudioError,
  synthesizeSpotlightSpeech,
  transcribeSpotlightAudio,
  type SpotlightSpeechInput,
  type SpotlightTranscriptionInput,
  extractTranscriptionText,
} from "./audio.js";
import { resolveSpeechAudioConfig } from "./voice/config.js";
import { VoiceRemoteRegistry, isVoiceRemotePublicPath } from "./voiceRemote.js";
import { renderVoiceRemoteHtml } from "./voiceRemotePage.js";

export const SPOTLIGHT_SERVER_VERSION = (
  JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string }
).version;

export interface BuildServerOptions {
  runManager: RunManager;
  projectId: string;
  apiKeys?: string[];
  /** Shared HS256 secret for verifying short-lived BFF-minted scoped session JWTs. */
  jwtSecret?: string;
  /** Optional custom JWT / OIDC verifier returning scoped claims. */
  verifyToken?: SpotlightAuthOptions["verifyToken"];
  /** Fail closed at startup if neither apiKeys nor JWT auth is configured. */
  requireAuth?: boolean;
  corsOrigin?: string | string[];
  uiPrompts?: Record<string, unknown>;
  videoChannels?: Array<{ id: string; name: string; aliases: string[] }>;
  videoStreams?: Array<{ id: string; url: string }>;
  mediaTokenSecret?: string;
  durableState?: SpotlightDurableState;
  capabilitySessionTtlMs?: number;
  modelCatalog?: () => Promise<SpotlightModelCatalogEntry[]>;
  defaultModel?: string;
  /** Max requests per 60s window for expensive LLM/audio/utterance routes (0 disables). */
  rateLimitMaxRequests?: number;
  /** Optional project-specific Fastify route extension hook. */
  projectRoutes?: ProjectPack["registerRoutes"];
  /** Authoritative deployment environment ID verified on initialize/requests (T15). */
  environmentId?: string;
  /** Optional dynamic active project revision resolver (multi-project mode). */
  getActiveProjectConfig?: () => SpotlightProjectRevisionV1 | null;
}

function startSse(reply: FastifyReply): void {
  // Hijacked responses must forward headers set by Fastify hooks, including CORS.
  reply.hijack();
  for (const [name, value] of Object.entries(reply.getHeaders())) {
    if (value !== undefined) reply.raw.setHeader(name, value);
  }
  reply.raw.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
}

function writeSse(reply: FastifyReply, event: unknown, seq?: number): void {
  const id = seq === undefined ? "" : `id: ${seq}\n`;
  reply.raw.write(`${id}data: ${JSON.stringify(event)}\n\n`);
}

function initializeResponse(
  request: SpotlightInitializeRequest,
  options: BuildServerOptions,
  capabilitySession: SpotlightCapabilitySession,
): SpotlightInitializeResponse {
  const readyBrowserTools = new Set(
    request.toolManifest.tools
      .filter(
        (tool) =>
          deriveToolTier(tool) !== "mutate" ||
          tool.requiresConfirmation === true,
      )
      .map((tool) => tool.name),
  );
  const serverTools = new Set(options.runManager.listServerToolNames());
  const tools = request.toolManifest.tools.map((tool) => {
    const unsupported =
      deriveToolTier(tool) === "mutate" && tool.requiresConfirmation !== true;
    return {
      name: tool.name,
      target: "browser" as const,
      status: unsupported ? ("unsupported" as const) : ("ready" as const),
      ...(unsupported
        ? { reason: "Mutating client Tools must require explicit approval" }
        : {}),
    };
  });
  const skills = (request.skills ?? []).map(
    (skill: SpotlightSkillRegistration) => {
      const dependencies = (skill.dependencies?.tools ?? []).map((tool) =>
        typeof tool === "string" ? tool : tool.value,
      );
      const missingTools = dependencies.filter(
        (name) => !readyBrowserTools.has(name) && !serverTools.has(name),
      );
      return {
        name: skill.name,
        status:
          missingTools.length === 0 ? ("ready" as const) : ("missing" as const),
        missingTools,
        allowImplicitInvocation: skill.allowImplicitInvocation !== false,
        ...(missingTools.length > 0
          ? { reason: `Missing tool dependencies: ${missingTools.join(", ")}` }
          : {}),
      };
    },
  );
  return {
    protocolVersion: SPOTLIGHT_APP_PROTOCOL_V1,
    serverInfo: {
      name: "@inupedia/spotlight-server",
      version: SPOTLIGHT_SERVER_VERSION,
      runtime: "dsh",
    },
    projectId: options.projectId,
    ...(options.environmentId ? { environmentId: options.environmentId } : {}),
    ...(options.getActiveProjectConfig?.()
      ? { configRevision: String(options.getActiveProjectConfig()!.revision) }
      : {}),
    acceptedManifestDigest: request.toolManifest.manifestDigest,
    capabilitySession,
    capabilities: {
      transports: ["sse"],
      cancellation: true,
      threadResume: true,
      eventReplay: true,
      streamingDeltas: true,
      toolProgress: true,
      serverApprovals: true,
      dynamicTools: true,
      userQuestions: true,
      actionCards: true,
      activeToolRefs: true,
    },
    tools,
    skills,
  };
}

/**
 * Where to resume an event stream. `Last-Event-ID` is set automatically by
 * EventSource; the query parameter lets a fetch-based reader do the same.
 */
function resumeCursor(
  header: string | string[] | undefined,
  query: unknown,
): number {
  const raw =
    (typeof header === "string" ? header : header?.[0]) ??
    (typeof query === "string" ? query : undefined);
  const parsed = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export async function buildServer(options: BuildServerOptions) {
  const hasAnyAuth = Boolean(
    options.apiKeys?.some((key) => key.trim()) ||
      options.jwtSecret?.trim() ||
      options.verifyToken,
  );
  if (options.requireAuth && !hasAnyAuth) {
    throw new Error(
      "Spotlight Server requires authentication in production: configure SPOTLIGHT_API_KEYS or SPOTLIGHT_JWT_SECRET (or set SPOTLIGHT_ALLOW_UNAUTHENTICATED=true for local development).",
    );
  }
  const app = Fastify({ logger: true, bodyLimit: 12 * 1024 * 1024 });
  const durableState = options.durableState ?? new SpotlightDurableState();
  const requestAuth = new WeakMap<FastifyRequest, RunAuthContext>();
  const getAuth = (request: FastifyRequest): RunAuthContext =>
    requestAuth.get(request) ?? { mode: "unauthenticated" };
  const turnRateLimiter = new SlidingWindowRateLimiter(
    options.rateLimitMaxRequests ?? 120,
    60_000,
  );
  const mediaTokenSecret =
    options.mediaTokenSecret?.trim() ||
    options.apiKeys?.[0] ||
    randomBytes(32).toString("hex");
  const videoStreams = new Map(
    (options.videoStreams ?? []).map((stream) => [stream.id, stream.url]),
  );
  await app.register(cors, {
    origin: options.corsOrigin ?? "*",
    methods: ["GET", "POST", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-Spotlight-Api-Key",
      "Last-Event-ID",
    ],
  });
  const voiceRemote = new VoiceRemoteRegistry();

  const enforceRateLimit = (
    request: FastifyRequest,
    reply: FastifyReply,
    bucket: string,
  ): boolean => {
    const auth = getAuth(request);
    const key = `${bucket}:${auth.subjectId ?? request.ip ?? "anon"}`;
    const result = turnRateLimiter.allow(key);
    if (!result.allowed) {
      reply.header("Retry-After", String(Math.ceil(result.retryAfterMs / 1000)));
      reply.status(429).send({
        error: {
          code: "RATE_LIMITED",
          message: "Too many requests; please retry shortly",
          retryable: true,
        },
      });
      return false;
    }
    return true;
  };

  app.addHook("preHandler", async (request, reply) => {
    const path = request.url.split("?")[0] ?? request.url;
    if (path === "/health" || path === "/ready") return;
    if (request.method === "GET" && /^\/v1\/media\/[^/]+$/u.test(path)) return;
    if (isVoiceRemotePublicPath(path)) return;
    const result = await authenticateRequest(request.headers, {
      apiKeys: options.apiKeys,
      jwtSecret: options.jwtSecret,
      verifyToken: options.verifyToken,
      projectId: options.projectId,
    });
    if (!result.ok) {
      return reply
        .status(result.status)
        .send({ error: { code: result.code, message: result.message } });
    }
    requestAuth.set(request, result.auth);
  });

  app.get("/health", async () => ({
    ok: true,
    service: "@inupedia/spotlight-server",
    version: SPOTLIGHT_SERVER_VERSION,
    runtime: "dsh",
    projectId: options.projectId,
  }));

  app.get("/ready", async (request, reply) => {
    const readiness =
      typeof options.runManager.checkReadiness === "function"
        ? await options.runManager.checkReadiness(request.signal)
        : {
            ok: durableState.isHealthy(),
            checks: {
              durableState: { ok: durableState.isHealthy() },
              knowledge: { ok: true, provider: null },
              webSearch: { ok: true, provider: null },
            },
          };
    return reply.status(readiness.ok ? 200 : 503).send({
      ...readiness,
      service: "@inupedia/spotlight-server",
      version: SPOTLIGHT_SERVER_VERSION,
      projectId: options.projectId,
    });
  });
  app.get("/v1/meta/host-tools", async () => ({
    version: SPOTLIGHT_SERVER_VERSION,
    tools: [],
  }));

  app.get("/v1/meta/models", async (_request, reply) => {
    if (!options.modelCatalog) {
      return reply.status(404).send({
        error: {
          code: "MODEL_CATALOG_UNAVAILABLE",
          message: "Model selection is not configured",
        },
      });
    }
    try {
      return {
        models: await options.modelCatalog(),
        defaultModel: options.defaultModel ?? null,
      };
    } catch {
      return reply.status(502).send({
        error: {
          code: "MODEL_CATALOG_UNAVAILABLE",
          message: "Could not load models from the configured provider",
        },
      });
    }
  });
  app.get("/v1/meta/ui-prompts", async () => ({
    projectId: options.projectId,
    prompts: options.uiPrompts ?? {
      capabilityHelpPatterns: [],
      suggestionChips: { default: ["你能做什么"] },
    },
  }));
  app.get("/v1/meta/video-channels", async () => ({
    projectId: options.projectId,
    channels: options.videoChannels ?? [],
  }));
  app.post("/v1/media/:id/session", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!videoStreams.has(id)) {
      return reply.status(404).send({
        error: {
          code: "VIDEO_STREAM_NOT_FOUND",
          message: "Video stream is not configured",
        },
      });
    }

    const expiresAt = Math.floor(Date.now() / 1000) + 6 * 60 * 60;
    const payload = Buffer.from(JSON.stringify({ id, expiresAt })).toString(
      "base64url",
    );
    const signature = createHmac("sha256", mediaTokenSecret)
      .update(payload)
      .digest("base64url");
    return {
      playbackUrl: `/v1/media/${encodeURIComponent(id)}?token=${payload}.${signature}`,
      expiresAt,
    };
  });
  app.get("/v1/media/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const sourceUrl = videoStreams.get(id);
    if (!sourceUrl) {
      return reply.status(404).send({
        error: {
          code: "VIDEO_STREAM_NOT_FOUND",
          message: "Video stream is not configured",
        },
      });
    }

    const token = (request.query as { token?: unknown }).token;
    if (typeof token !== "string") {
      return reply.status(401).send({
        error: {
          code: "INVALID_VIDEO_SESSION",
          message: "Video session is invalid or expired",
        },
      });
    }
    const [payload, suppliedSignature, extra] = token.split(".");
    if (!payload || !suppliedSignature || extra !== undefined) {
      return reply.status(401).send({
        error: {
          code: "INVALID_VIDEO_SESSION",
          message: "Video session is invalid or expired",
        },
      });
    }
    const expectedSignature = createHmac("sha256", mediaTokenSecret)
      .update(payload)
      .digest();
    let validSignature = false;
    try {
      const actualSignature = Buffer.from(suppliedSignature, "base64url");
      validSignature =
        actualSignature.length === expectedSignature.length &&
        timingSafeEqual(actualSignature, expectedSignature);
    } catch {
      validSignature = false;
    }
    let tokenPayload: { id?: unknown; expiresAt?: unknown } | undefined;
    try {
      tokenPayload = JSON.parse(
        Buffer.from(payload, "base64url").toString("utf8"),
      );
    } catch {
      tokenPayload = undefined;
    }
    if (
      !validSignature ||
      tokenPayload?.id !== id ||
      typeof tokenPayload.expiresAt !== "number" ||
      tokenPayload.expiresAt <= Math.floor(Date.now() / 1000)
    ) {
      return reply.status(401).send({
        error: {
          code: "INVALID_VIDEO_SESSION",
          message: "Video session is invalid or expired",
        },
      });
    }

    reply.hijack();
    const response = reply.raw;
    let responseStarted = false;
    let finished = false;
    const upstream = new WebSocket(sourceUrl);
    upstream.binaryType = "arraybuffer";
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(connectTimer);
      try {
        upstream.close();
      } catch {
        // Ignore a close racing with an upstream error.
      }
      if (!response.writableEnded) response.end();
    };
    const fail = () => {
      if (finished) return;
      finished = true;
      clearTimeout(connectTimer);
      try {
        upstream.close();
      } catch {
        // Ignore a close racing with an upstream error.
      }
      if (!response.writableEnded) {
        if (!responseStarted) {
          response.writeHead(502, {
            "content-type": "text/plain; charset=utf-8",
          });
        }
        response.end(
          responseStarted ? undefined : "Upstream video stream unavailable",
        );
      }
    };
    const connectTimer = setTimeout(fail, 15_000);
    request.raw.once("aborted", finish);
    response.once("close", () => {
      if (!response.writableEnded) finish();
    });
    upstream.addEventListener("open", () => {
      if (finished) return;
      clearTimeout(connectTimer);
      responseStarted = true;
      response.writeHead(200, {
        "content-type": "video/x-flv",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-accel-buffering": "no",
        connection: "keep-alive",
        "transfer-encoding": "chunked",
      });
      response.flushHeaders();
    });
    upstream.addEventListener("message", (event) => {
      if (finished || typeof event.data === "string") return;
      if (event.data instanceof ArrayBuffer) {
        response.write(Buffer.from(event.data));
      } else if (ArrayBuffer.isView(event.data)) {
        response.write(
          Buffer.from(
            event.data.buffer,
            event.data.byteOffset,
            event.data.byteLength,
          ),
        );
      }
    });
    upstream.addEventListener("close", finish, { once: true });
    upstream.addEventListener("error", fail, { once: true });
    return reply;
  });
  app.get("/v1/diagnostics", async () => ({
    projectId: options.projectId,
    serverVersion: SPOTLIGHT_SERVER_VERSION,
    stateDigest: durableState.snapshotDigest(),
    providers: {
      knowledge: options.runManager.providerIds().knowledge,
      webSearch: options.runManager.providerIds().webSearch,
    },
    serverTools: options.runManager.listServerToolNames(),
    audio: (() => {
      let sttKind = "unconfigured";
      let ttsKind = "unconfigured";
      let sttModel = "";
      let ttsModel = "";
      let sttConfigured = false;
      let ttsConfigured = false;
      try {
        const stt = resolveSpeechAudioConfig(process.env, "stt");
        sttKind = stt.kind;
        sttModel = stt.sttModel;
        sttConfigured = true;
      } catch {
        // STT not configured.
      }
      try {
        const tts = resolveSpeechAudioConfig(process.env, "tts");
        ttsKind = tts.kind;
        ttsModel = tts.ttsModel;
        ttsConfigured = true;
      } catch {
        // TTS not configured.
      }
      return {
        provider: sttKind === ttsKind ? sttKind : `${sttKind}+${ttsKind}`,
        sttProvider: sttKind,
        ttsProvider: ttsKind,
        configured: sttConfigured && ttsConfigured,
        sttModel,
        ttsModel,
      };
    })(),
  }));

  app.post<{ Body: SpotlightTranscriptionInput }>(
    "/v1/audio/transcriptions",
    async (request, reply) => {
      if (!enforceRateLimit(request, reply, "audio")) return;
      try {
        return await transcribeSpotlightAudio(
          request.body,
          process.env,
          request.signal,
        );
      } catch (error) {
        if (error instanceof SpotlightAudioError) {
          return reply.status(error.statusCode).send({
            error: { code: error.code, message: error.message },
          });
        }
        throw error;
      }
    },
  );

  const serveVoiceRemotePage = async (_request: FastifyRequest, reply: FastifyReply) => {
    return reply
      .header("Content-Type", "text/html; charset=utf-8")
      .header("Cache-Control", "no-store")
      .send(renderVoiceRemoteHtml(options.projectId));
  };
  app.get("/voice-remote", serveVoiceRemotePage);
  app.get("/v1/voice-remote/page", serveVoiceRemotePage);

  app.post("/v1/voice-remote/sessions", async () => {
    const created = voiceRemote.create(options.projectId);
    return {
      token: created.token,
      expiresAt: created.expiresAt,
      projectId: options.projectId,
      remotePagePath: "/voice-remote",
    };
  });

  app.get<{ Params: { token: string } }>(
    "/v1/voice-remote/sessions/:token",
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const view = voiceRemote.publicView(request.params.token);
      if (!view) {
        return reply.status(404).send({
          error: {
            code: "VOICE_REMOTE_EXPIRED",
            message: "配对已失效，请重新扫码。",
          },
        });
      }
      return view;
    },
  );

  app.post<{ Params: { token: string } }>(
    "/v1/voice-remote/sessions/:token/heartbeat",
    async (request, reply) => {
      const session = voiceRemote.touchPhone(request.params.token);
      if (!session) {
        return reply.status(404).send({
          error: {
            code: "VOICE_REMOTE_EXPIRED",
            message: "配对已失效，请重新扫码。",
          },
        });
      }
      return voiceRemote.publicView(request.params.token);
    },
  );

  app.get<{ Params: { token: string } }>(
    "/v1/voice-remote/sessions/:token/pending",
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      if (!voiceRemote.get(request.params.token)) {
        return reply.status(404).send({
          error: {
            code: "VOICE_REMOTE_EXPIRED",
            message: "配对已失效，请重新扫码。",
          },
        });
      }
      return { utterances: voiceRemote.takePending(request.params.token) };
    },
  );

  app.get<{ Params: { token: string } }>(
    "/v1/voice-remote/sessions/:token/events",
    async (request, reply) => {
      if (!voiceRemote.get(request.params.token)) {
        return reply.status(404).send({
          error: {
            code: "VOICE_REMOTE_EXPIRED",
            message: "配对已失效，请重新扫码。",
          },
        });
      }
      startSse(reply);
      const unsubscribe = voiceRemote.subscribe(request.params.token, (event) => {
        if (!reply.raw.writableEnded) {
          reply.raw.write(
            `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
          );
        }
      });
      const heartbeat = setInterval(() => {
        if (!reply.raw.writableEnded) {
          writeSse(reply, { type: "ping", at: Date.now() });
        }
      }, 15_000);
      heartbeat.unref();
      request.raw.on("close", () => {
        clearInterval(heartbeat);
        unsubscribe?.();
      });
    },
  );

  app.post<{
    Params: { token: string };
    Body: SpotlightTranscriptionInput & { text?: string };
  }>("/v1/voice-remote/sessions/:token/utterance", async (request, reply) => {
    if (!enforceRateLimit(request, reply, "voice-remote")) return;
    if (!voiceRemote.get(request.params.token)) {
      return reply.status(404).send({
        error: {
          code: "VOICE_REMOTE_EXPIRED",
          message: "配对已失效，请重新扫码。",
        },
      });
    }
    try {
      const typed = request.body?.text?.trim();
      let text = typed ?? "";
      if (!text) {
        const raw = await transcribeSpotlightAudio(
          request.body,
          process.env,
          request.signal,
        );
        text = extractTranscriptionText(raw);
      }
      const utterance = voiceRemote.enqueue(request.params.token, text);
      if (!utterance) {
        return reply.status(400).send({
          error: {
            code: "EMPTY_UTTERANCE",
            message: "没识别到内容，请再说一次。",
          },
        });
      }
      return { ok: true, text: utterance.text, id: utterance.id };
    } catch (error) {
      if (error instanceof SpotlightAudioError) {
        return reply.status(error.statusCode).send({
          error: { code: error.code, message: error.message },
        });
      }
      throw error;
    }
  });

  app.post<{ Body: SpotlightSpeechInput }>(
    "/v1/audio/speech",
    async (request, reply) => {
      if (!enforceRateLimit(request, reply, "audio")) return;
      try {
        const audio = await synthesizeSpotlightSpeech(
          request.body,
          process.env,
          request.signal,
        );
        return reply
          .header("Content-Type", audio.contentType)
          .send(audio.buffer);
      } catch (error) {
        if (error instanceof SpotlightAudioError) {
          return reply.status(error.statusCode).send({
            error: { code: error.code, message: error.message },
          });
        }
        throw error;
      }
    },
  );

  app.post<{ Body: SpotlightInitializeRequest }>(
    "/v1/initialize",
    async (request, reply) => {
      const body = request.body;
      if (body?.protocolVersion !== SPOTLIGHT_APP_PROTOCOL_V1) {
        return reply.status(400).send({
          error: {
            code: "PROTOCOL_VERSION_UNSUPPORTED",
            message: `Expected ${SPOTLIGHT_APP_PROTOCOL_V1}`,
          },
        });
      }
      if (body.projectId !== options.projectId) {
        return reply.status(403).send({
          error: {
            code: "PROJECT_FORBIDDEN",
            message: "Project is not loaded",
          },
        });
      }
      if (
        options.environmentId &&
        body.environmentId &&
        body.environmentId !== options.environmentId
      ) {
        return reply.status(403).send({
          error: {
            code: "PROJECT_ENV_MISMATCH",
            message: `Environment "${body.environmentId}" does not match server "${options.environmentId}"`,
          },
        });
      }
      if (body.toolManifest?.projectId !== options.projectId) {
        return reply.status(400).send({
          error: {
            code: "MANIFEST_PROJECT_MISMATCH",
            message: "Tool manifest project does not match",
          },
        });
      }
      const pinnedManifest = options.runManager.getTrustedToolManifest?.();
      if (pinnedManifest && options.runManager.isTrustedManifestEnforced?.()) {
        const pinnedMap = new Map(
          pinnedManifest.tools.map((tool) => [tool.name, tool] as const),
        );
        try {
          resolveTrustedActiveTools({
            trustedTools: pinnedMap,
            activeTools: body.toolManifest.tools ?? [],
            enforceTrustedManifest: true,
          });
        } catch (err) {
          if (err instanceof UntrustedDynamicToolError) {
            return reply.status(403).send({
              error: {
                code: err.code,
                message: err.message,
              },
            });
          }
          throw err;
        }
      }
      const authoritativeManifest = pinnedManifest ?? body.toolManifest;
      const stored = durableState.createCapability({
        projectId: options.projectId,
        manifest: authoritativeManifest,
        registrations: body.skills ?? [],
        skills: body.skillDefinitions ?? [],
        ttlMs: options.capabilitySessionTtlMs,
      });
      return initializeResponse(
        { ...body, toolManifest: authoritativeManifest },
        options,
        {
          id: stored.id,
          projectId: stored.projectId,
          manifestDigest: stored.manifestDigest,
          createdAt: stored.createdAt,
          expiresAt: stored.expiresAt,
        },
      );
    },
  );

  app.get("/v1/threads", async (request) => {
    const auth = getAuth(request);
    return {
      threads: durableState.listThreads(
        options.projectId,
        false,
        auth.mode === "jwt" ? auth.subjectId : undefined,
      ),
    };
  });

  app.post<{ Body: SpotlightThreadStartRequest }>(
    "/v1/threads",
    async (request, reply) => {
      if (request.body?.projectId !== options.projectId) {
        return reply.status(403).send({
          error: {
            code: "PROJECT_FORBIDDEN",
            message: "Project is not loaded",
          },
        });
      }
      const auth = getAuth(request);
      try {
        return {
          thread: durableState.createThread(
            options.projectId,
            request.body.threadId,
            auth.mode === "jwt" ? auth.subjectId : undefined,
          ),
        };
      } catch (error) {
        if (error instanceof Error && error.message === "THREAD_FORBIDDEN") {
          return reply.status(403).send({
            error: {
              code: "THREAD_FORBIDDEN",
              message: "Thread belongs to a different user",
            },
          });
        }
        throw error;
      }
    },
  );

  app.get<{ Params: { threadId: string } }>(
    "/v1/threads/:threadId",
    async (request, reply) => {
      const auth = getAuth(request);
      const thread = durableState.getThread(
        request.params.threadId,
        auth.mode === "jwt" ? auth.subjectId : undefined,
      );
      return thread
        ? { thread, turns: durableState.threadTurns(thread.id) }
        : reply.status(404).send({ error: { code: "THREAD_NOT_FOUND" } });
    },
  );

  app.post<{ Params: { threadId: string } }>(
    "/v1/threads/:threadId/fork",
    async (request, reply) => {
      const auth = getAuth(request);
      const thread = durableState.forkThread(
        request.params.threadId,
        auth.mode === "jwt" ? auth.subjectId : undefined,
      );
      if (!thread) {
        return reply.status(404).send({ error: { code: "THREAD_NOT_FOUND" } });
      }
      if (typeof options.runManager.forkThreadCheckpoint === "function") {
        await options.runManager.forkThreadCheckpoint(
          request.params.threadId,
          thread.id,
        );
      }
      return { thread };
    },
  );

  app.delete<{ Params: { threadId: string } }>(
    "/v1/threads/:threadId",
    async (request, reply) => {
      const auth = getAuth(request);
      const thread = durableState.archiveThread(
        request.params.threadId,
        auth.mode === "jwt" ? auth.subjectId : undefined,
      );
      return thread
        ? { thread }
        : reply.status(404).send({ error: { code: "THREAD_NOT_FOUND" } });
    },
  );

  app.post<{ Params: { threadId: string }; Body: SpotlightTurnStartRequest }>(
    "/v1/threads/:threadId/turns",
    async (request, reply) => {
      if (!enforceRateLimit(request, reply, "turns")) return;
      const auth = getAuth(request);
      const body = request.body;
      if (typeof body?.input !== "string" || !body.input.trim()) {
        return reply.status(400).send({
          error: { code: "BAD_REQUEST", message: "input is required" },
        });
      }
      if (body.projectId && body.projectId !== options.projectId) {
        return reply.status(403).send({
          error: {
            code: "PROJECT_FORBIDDEN",
            message: "Project is not loaded",
          },
        });
      }
      if (
        Array.isArray(body.activeTools) &&
        Array.isArray(body.activeToolNames)
      ) {
        return reply.status(400).send({
          error: {
            code: "BAD_REQUEST",
            message: "activeTools and activeToolNames are mutually exclusive",
          },
        });
      }
      const capability = durableState.getCapability(body.capabilitySessionId);
      if (body.capabilitySessionId && !capability) {
        return reply.status(409).send({
          error: {
            code: "CAPABILITY_SESSION_EXPIRED",
            message:
              "Capability session is missing or expired; initialize again",
            retryable: true,
          },
        });
      }
      if (capability && capability.projectId !== options.projectId) {
        return reply.status(403).send({
          error: { code: "CAPABILITY_SESSION_FORBIDDEN" },
        });
      }
      if (
        capability &&
        body.clientToolManifest &&
        body.clientToolManifest.manifestDigest !== capability.manifestDigest
      ) {
        return reply.status(409).send({
          error: {
            code: "CAPABILITY_DIGEST_MISMATCH",
            message:
              "Turn manifest does not match the initialized capability session",
          },
        });
      }
      const resolvedBody: SpotlightTurnStartRequest = {
        ...body,
        // Verified JWT subject overrides any untrusted body-supplied memorySubjectId.
        memorySubjectId:
          auth.mode === "jwt" && auth.subjectId
            ? auth.subjectId
            : body.memorySubjectId,
        clientToolManifest: body.clientToolManifest ?? capability?.toolManifest,
        skills: body.skills ?? capability?.skills,
        frontendBuildId:
          body.frontendBuildId ?? capability?.toolManifest.frontendBuildId,
        clientToolsManifestVersion:
          body.clientToolsManifestVersion ?? capability?.manifestDigest,
      };
      const manifestTools = resolvedBody.clientToolManifest?.tools ?? [];
      try {
        assertRegisterableClientTools(manifestTools);
        if (Array.isArray(resolvedBody.activeTools)) {
          assertRegisterableClientTools(resolvedBody.activeTools);
        }
      } catch (error) {
        if (!(error instanceof UnsupportedToolTierError)) throw error;
        return reply.status(400).send({
          error: {
            code: "TOOL_TIER_UNSUPPORTED",
            message: error.message,
            retryable: false,
            details: { tools: error.tools },
          },
        });
      }
      try {
        durableState.createThread(
          options.projectId,
          request.params.threadId,
          auth.mode === "jwt" ? auth.subjectId : undefined,
        );
      } catch (error) {
        if (error instanceof Error && error.message === "THREAD_FORBIDDEN") {
          return reply.status(403).send({
            error: {
              code: "THREAD_FORBIDDEN",
              message: "Thread belongs to a different user",
            },
          });
        }
        throw error;
      }
      const { input, ...rest } = resolvedBody;
      let run: { id: string };
      try {
        run = options.runManager.createRun({
          ...rest,
          projectId: options.projectId,
          sessionId: request.params.threadId,
          userQuestion: input,
          auth,
        });
      } catch (error) {
        if (error instanceof UntrustedDynamicToolError) {
          return reply.status(403).send({
            error: {
              code: error.code,
              message: error.message,
              retryable: false,
              details: { tools: error.tools },
            },
          });
        }
        if (error instanceof UnsupportedToolTierError) {
          return reply.status(400).send({
            error: {
              code: "TOOL_TIER_UNSUPPORTED",
              message: error.message,
              retryable: false,
              details: { tools: error.tools },
            },
          });
        }
        throw error;
      }
      const state = options.runManager.getRun(run.id)!;
      const turn: SpotlightTurn = {
        id: run.id,
        threadId: request.params.threadId,
        status: "in_progress",
        startedAt: state.startedAt,
      };
      return { turn };
    },
  );

  app.get<{
    Params: { turnId: string };
    Querystring: { lastEventId?: string };
  }>("/v1/turns/:turnId/events", async (request, reply) => {
    const state = options.runManager.getRun(request.params.turnId);
    const afterSeq = resumeCursor(
      request.headers["last-event-id"],
      request.query?.lastEventId,
    );
    if (!state) {
      const stored = durableState.getTurn(request.params.turnId);
      if (stored) {
        startSse(reply);
        const canonical = durableState.getCanonicalTurnEvents(
          stored.id,
          afterSeq,
        );
        if (canonical.length > 0) {
          for (const event of canonical) {
            writeSse(reply, event, event.seq);
          }
        } else if (!stored.canonicalEvents?.length) {
          // Legacy migrated turn without canonical event log.
          const projector = new SpotlightLifecycleProjector(
            stored.threadId,
            stored.id,
            stored.startedAt,
            stored.request.skills,
          );
          const projected = [
            projector.startEvent(),
            ...stored.events.flatMap((event) =>
              projector.project(event as SpotlightServerRunEvent),
            ),
          ];
          for (const event of projected) {
            if (event.seq > afterSeq) writeSse(reply, event, event.seq);
          }
        }
        reply.raw.end();
        return;
      }
      const expired = options.runManager.isExpired(request.params.turnId);
      return reply.status(expired ? 410 : 404).send({
        error: expired
          ? { code: "TURN_EXPIRED", message: "Turn is no longer retained" }
          : { code: "TURN_NOT_FOUND", message: "Turn not found" },
      });
    }
    startSse(reply);
    let unsubscribe: (() => void) | null = null;
    let heartbeat: NodeJS.Timeout | null = null;
    const send = (event: SpotlightTurnEvent) => {
      writeSse(reply, event, event.seq);
      if (event.type === "turn.completed" || event.type === "turn.failed") {
        if (heartbeat) clearInterval(heartbeat);
        unsubscribe?.();
        reply.raw.end();
      }
    };
    unsubscribe = options.runManager.subscribeTurn(state.id, send, afterSeq);
    if (!reply.raw.writableEnded) {
      heartbeat = setInterval(
        () =>
          writeSse(reply, {
            type: "ping",
            at: Date.now(),
            threadId: state.sessionId ?? state.id,
            turnId: state.id,
          }),
        15_000,
      );
      heartbeat.unref();
    }
    request.raw.on("close", () => {
      if (heartbeat) clearInterval(heartbeat);
      unsubscribe?.();
    });
  });

  app.post<{ Params: { turnId: string }; Body: HostToolResultRequest }>(
    "/v1/turns/:turnId/tool-results",
    async (request, reply) => {
      try {
        if (
          typeof options.runManager.completeHostActionDetailed === "function"
        ) {
          const outcome = options.runManager.completeHostActionDetailed(
            request.params.turnId,
            request.body,
          );
          if (outcome.ok) {
            return {
              ok: true,
              ...(typeof outcome.acceptedRevision === "number"
                ? { acceptedRevision: outcome.acceptedRevision }
                : {}),
              ...(outcome.status === "duplicate" ? { idempotent: true } : {}),
            };
          }
          if (outcome.code === "TOOL_APPROVAL_REQUIRED") {
            return reply.status(403).send({
              error: {
                code: "TOOL_APPROVAL_REQUIRED",
                message:
                  "Tool requires explicit server approval before results are accepted",
              },
            });
          }
          if (
            outcome.code === "ACTIVE_SET_STALE" ||
            outcome.code === "CONFLICTING_DUPLICATE_RESULT"
          ) {
            return reply.status(409).send({
              error: {
                code: outcome.code,
                message: outcome.message ?? outcome.code,
                details:
                  typeof outcome.currentRevision === "number"
                    ? { currentRevision: outcome.currentRevision }
                    : undefined,
              },
            });
          }
          if (
            outcome.code === "UNTRUSTED_TOOL_UPDATE" ||
            outcome.code === "SCOPE_MISMATCH"
          ) {
            return reply.status(403).send({
              error: {
                code: outcome.code,
                message: outcome.message ?? outcome.code,
              },
            });
          }
          return reply
            .status(404)
            .send({ error: { code: "CLIENT_TOOL_CALL_NOT_FOUND" } });
        }
        return options.runManager.completeHostAction(
          request.params.turnId,
          request.body,
        )
          ? { ok: true }
          : reply
              .status(404)
              .send({ error: { code: "CLIENT_TOOL_CALL_NOT_FOUND" } });
      } catch (error) {
        if (error instanceof UntrustedDynamicToolError) {
          return reply.status(403).send({
            error: {
              code: error.code,
              message: error.message,
              retryable: false,
              details: { tools: error.tools },
            },
          });
        }
        if (error instanceof UnsupportedToolTierError) {
          return reply.status(400).send({
            error: {
              code: "TOOL_TIER_UNSUPPORTED",
              message: error.message,
              retryable: false,
              details: { tools: error.tools },
            },
          });
        }
        throw error;
      }
    },
  );

  app.post<{
    Params: { turnId: string };
    Body: SpotlightActiveToolsResyncRequest;
  }>("/v1/turns/:turnId/active-tools", async (request, reply) => {
    const body = request.body;
    if (
      !body ||
      typeof body.scopeId !== "string" ||
      !Array.isArray(body.activeToolNames) ||
      typeof body.baseRevision !== "number" ||
      typeof body.revision !== "number"
    ) {
      return reply.status(400).send({
        error: {
          code: "BAD_REQUEST",
          message:
            "scopeId, baseRevision, revision, and activeToolNames are required",
        },
      });
    }
    const res = options.runManager.resyncActiveTools?.(
      request.params.turnId,
      body,
    );
    if (!res) {
      return reply.status(404).send({ error: { code: "TURN_NOT_FOUND" } });
    }
    if (!res.ok) {
      return reply.status(res.code === "ACTIVE_SET_STALE" ? 409 : 403).send({
        error: {
          code: res.code,
          message: res.message,
          details: { currentRevision: res.currentRevision },
        },
      });
    }
    return {
      ok: true,
      acceptedRevision: res.acceptedRevision,
      activeToolNames: res.activeDescriptors.map((d) => d.name).sort(),
    };
  });

  app.post<{
    Params: { turnId: string };
    Body: SpotlightUserQuestionAnswerRequest;
  }>("/v1/turns/:turnId/questions", async (request, reply) =>
    options.runManager.answerUserQuestion(
      request.params.turnId,
      request.body ?? { requestId: "", answers: [] },
    )
      ? { ok: true }
      : reply.status(404).send({
          error: { code: "USER_QUESTION_NOT_FOUND" },
        }),
  );

  app.post<{ Params: { turnId: string }; Body: HostToolProgressRequest }>(
    "/v1/turns/:turnId/tool-progress",
    async (request, reply) =>
      options.runManager.reportHostProgress(
        request.params.turnId,
        request.body?.correlationId ?? "",
        request.body?.summary ?? "",
      )
        ? { ok: true }
        : reply
            .status(404)
            .send({ error: { code: "CLIENT_TOOL_CALL_NOT_FOUND" } }),
  );

  app.post<{ Params: { turnId: string }; Body: SpotlightToolApprovalRequest }>(
    "/v1/turns/:turnId/approvals",
    async (request, reply) => {
      const auth = getAuth(request);
      const outcome = options.runManager.decideHostApproval(
        request.params.turnId,
        request.body,
        auth.subjectId,
      );
      if (!outcome.ok) {
        return reply
          .status(outcome.code === "APPROVAL_INPUT_DIGEST_MISMATCH" ? 409 : 404)
          .send({ error: { code: outcome.code } });
      }
      return outcome;
    },
  );

  app.delete<{ Params: { turnId: string } }>(
    "/v1/turns/:turnId",
    async (request, reply) =>
      options.runManager.cancelRun(request.params.turnId)
        ? { ok: true }
        : reply.status(404).send({ error: { code: "TURN_NOT_FOUND" } }),
  );

  app.post<{ Body: Record<string, unknown> }>(
    "/v1/runs",
    async (request, reply) => {
      const body = request.body;
      if (typeof body?.userQuestion !== "string" || !body.userQuestion.trim()) {
        return reply.status(400).send({
          error: { code: "BAD_REQUEST", message: "userQuestion is required" },
        });
      }
      if (body.projectId && body.projectId !== options.projectId) {
        return reply.status(403).send({
          error: {
            code: "PROJECT_FORBIDDEN",
            message: "Project is not loaded",
          },
        });
      }
      if (
        Array.isArray(body.activeTools) &&
        Array.isArray(body.activeToolNames)
      ) {
        return reply.status(400).send({
          error: {
            code: "BAD_REQUEST",
            message: "activeTools and activeToolNames are mutually exclusive",
          },
        });
      }
      const manifestTools = (
        body.clientToolManifest as
          { tools?: FrontendToolDescriptorV1[] } | undefined
      )?.tools;
      try {
        assertRegisterableClientTools(manifestTools ?? []);
      } catch (error) {
        if (!(error instanceof UnsupportedToolTierError)) throw error;
        return reply.status(400).send({
          error: {
            code: "TOOL_TIER_UNSUPPORTED",
            message: error.message,
            retryable: false,
            details: { tools: error.tools },
          },
        });
      }
      const run = options.runManager.createRun(
        body as unknown as Parameters<RunManager["createRun"]>[0],
      );
      return { runId: run.id };
    },
  );
  app.get<{ Params: { sessionId: string } }>(
    "/v1/sessions/:sessionId/runs",
    async (request) => ({
      sessionId: request.params.sessionId,
      runs: options.runManager.activeRunsForSession(request.params.sessionId),
    }),
  );
  app.get<{ Params: { runId: string }; Querystring: { lastEventId?: string } }>(
    "/v1/runs/:runId/events",
    async (request, reply) => {
      if (!options.runManager.getRun(request.params.runId)) {
        // A run that aged out is a different problem from one that never
        // existed: the client should stop retrying, not re-create the run.
        const expired = options.runManager.isExpired(request.params.runId);
        return reply.status(expired ? 410 : 404).send({
          error: expired
            ? { code: "RUN_EXPIRED", message: "Run is no longer retained" }
            : { code: "RUN_NOT_FOUND", message: "Run not found" },
        });
      }
      startSse(reply);
      let unsubscribe: (() => void) | null = null;
      let heartbeat: NodeJS.Timeout | null = null;
      const onEvent = (
        event: Parameters<Parameters<RunManager["subscribe"]>[1]>[0],
      ) => {
        writeSse(reply, event, event.seq);
        if (event.type === "run_completed" || event.type === "run_error") {
          if (heartbeat) clearInterval(heartbeat);
          unsubscribe?.();
          reply.raw.end();
        }
      };
      unsubscribe = options.runManager.subscribe(
        request.params.runId,
        onEvent,
        resumeCursor(
          request.headers["last-event-id"],
          request.query?.lastEventId,
        ),
      );
      if (!reply.raw.writableEnded) {
        heartbeat = setInterval(
          () => writeSse(reply, { type: "ping", at: Date.now() }),
          15_000,
        );
      }
      heartbeat?.unref();
      request.raw.on("close", () => {
        if (heartbeat) clearInterval(heartbeat);
        unsubscribe?.();
      });
    },
  );
  app.post<{ Params: { runId: string }; Body: HostToolResultRequest }>(
    "/v1/runs/:runId/host-results",
    async (request, reply) => {
      try {
        if (
          typeof options.runManager.completeHostActionDetailed === "function"
        ) {
          const outcome = options.runManager.completeHostActionDetailed(
            request.params.runId,
            request.body,
          );
          if (outcome.ok) return { ok: true };
          if (outcome.code === "TOOL_APPROVAL_REQUIRED") {
            return reply.status(403).send({
              error: {
                code: "TOOL_APPROVAL_REQUIRED",
                message:
                  "Tool requires explicit server approval before results are accepted",
              },
            });
          }
          return reply
            .status(404)
            .send({ error: { code: "HOST_ACTION_NOT_FOUND" } });
        }
        const ok = options.runManager.completeHostAction(
          request.params.runId,
          request.body,
        );
        return ok
          ? { ok: true }
          : reply.status(404).send({ error: { code: "HOST_ACTION_NOT_FOUND" } });
      } catch (error) {
        if (error instanceof UntrustedDynamicToolError) {
          return reply.status(403).send({
            error: {
              code: error.code,
              message: error.message,
              retryable: false,
              details: { tools: error.tools },
            },
          });
        }
        throw error;
      }
    },
  );
  app.delete<{ Params: { runId: string } }>(
    "/v1/runs/:runId",
    async (request, reply) => {
      return options.runManager.cancelRun(request.params.runId)
        ? { ok: true }
        : reply.status(404).send({ error: { code: "RUN_NOT_FOUND" } });
    },
  );
  if (options.projectRoutes) {
    await options.projectRoutes(app);
  }
  return app;
}
