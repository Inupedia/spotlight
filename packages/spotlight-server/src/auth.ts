import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { RunAuthContext } from "./contracts.js";

export interface ScopedJwtClaims {
  sub?: string;
  subjectId?: string;
  projectId?: string;
  tenantId?: string;
  roles?: string[];
  exp?: number;
  nbf?: number;
  iat?: number;
}

export interface SpotlightAuthOptions {
  apiKeys?: string[];
  jwtSecret?: string;
  verifyToken?: (token: string) => Promise<ScopedJwtClaims | null> | ScopedJwtClaims | null;
  projectId: string;
}

function digestBytes(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Constant-time API key match using fixed-length SHA-256 digests. */
export function matchApiKeyConstantTime(
  supplied: string,
  allowedKeys: readonly string[],
): boolean {
  if (!supplied || allowedKeys.length === 0) return false;
  const suppliedDigest = digestBytes(supplied);
  let matched = false;
  for (const key of allowedKeys) {
    if (!key) continue;
    const expectedDigest = digestBytes(key);
    if (timingSafeEqual(suppliedDigest, expectedDigest)) {
      matched = true;
    }
  }
  return matched;
}

/** Sign an HS256 scoped session JWT (useful for BFF token minting and tests). */
export function signScopedJwt(
  claims: ScopedJwtClaims,
  secret: string,
): string {
  const header = Buffer.from(
    JSON.stringify({ alg: "HS256", typ: "JWT" }),
  ).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signingInput = `${header}.${payload}`;
  const signature = createHmac("sha256", secret)
    .update(signingInput)
    .digest("base64url");
  return `${signingInput}.${signature}`;
}

/** Verify an HS256 scoped session JWT and return validated claims, or null. */
export function verifyScopedJwtHs256(
  token: string,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000),
): ScopedJwtClaims | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerPart, payloadPart, signaturePart] = parts as [
    string,
    string,
    string,
  ];
  try {
    const header = JSON.parse(
      Buffer.from(headerPart, "base64url").toString("utf8"),
    ) as { alg?: unknown };
    if (header?.alg !== "HS256") return null;

    const expectedSig = createHmac("sha256", secret)
      .update(`${headerPart}.${payloadPart}`)
      .digest();
    const actualSig = Buffer.from(signaturePart, "base64url");
    if (
      actualSig.length !== expectedSig.length ||
      !timingSafeEqual(actualSig, expectedSig)
    ) {
      return null;
    }

    const claims = JSON.parse(
      Buffer.from(payloadPart, "base64url").toString("utf8"),
    ) as ScopedJwtClaims;
    if (!claims || typeof claims !== "object") return null;
    if (typeof claims.exp === "number" && claims.exp <= nowSec) return null;
    if (typeof claims.nbf === "number" && claims.nbf > nowSec) return null;
    return claims;
  } catch {
    return null;
  }
}

export async function authenticateRequest(
  headers: Record<string, string | string[] | undefined>,
  options: SpotlightAuthOptions,
): Promise<
  | { ok: true; auth: RunAuthContext }
  | { ok: false; status: 401 | 403; code: string; message: string }
> {
  const apiKeys = (options.apiKeys ?? []).filter(Boolean);
  const hasJwtAuth = Boolean(options.jwtSecret?.trim() || options.verifyToken);
  const directHeader = headers["x-spotlight-api-key"];
  const directKey =
    typeof directHeader === "string"
      ? directHeader.trim()
      : Array.isArray(directHeader)
        ? directHeader[0]?.trim()
        : undefined;
  const authorizationHeader = headers.authorization;
  const authStr =
    typeof authorizationHeader === "string"
      ? authorizationHeader.trim()
      : Array.isArray(authorizationHeader)
        ? authorizationHeader[0]?.trim()
        : undefined;
  const bearerToken = authStr?.startsWith("Bearer ")
    ? authStr.slice(7).trim()
    : undefined;

  // Prefer verified scoped JWT when a Bearer JWT is presented and JWT auth is configured.
  if (bearerToken && hasJwtAuth && bearerToken.split(".").length === 3) {
    const claims = options.verifyToken
      ? await options.verifyToken(bearerToken)
      : options.jwtSecret
        ? verifyScopedJwtHs256(bearerToken, options.jwtSecret)
        : null;
    if (claims) {
      if (claims.projectId && claims.projectId !== options.projectId) {
        return {
          ok: false,
          status: 403,
          code: "PROJECT_FORBIDDEN",
          message: "Token is not valid for this project",
        };
      }
      const subjectId = (claims.subjectId ?? claims.sub)?.trim() || undefined;
      return {
        ok: true,
        auth: {
          mode: "jwt",
          subjectId,
          tenantId: claims.tenantId?.trim() || undefined,
          roles: Array.isArray(claims.roles) ? claims.roles : undefined,
          rawToken: bearerToken,
        },
      };
    }
  }

  // Fallback to constant-time API key check when API keys are configured.
  if (apiKeys.length > 0) {
    const supplied = directKey || bearerToken;
    if (supplied && matchApiKeyConstantTime(supplied, apiKeys)) {
      return {
        ok: true,
        auth: {
          mode: "api_key",
          rawToken: bearerToken,
        },
      };
    }
    return {
      ok: false,
      status: 401,
      code: "UNAUTHORIZED",
      message: "Invalid API key or token",
    };
  }

  if (hasJwtAuth) {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHORIZED",
      message: "Valid Bearer JWT is required",
    };
  }

  return {
    ok: true,
    auth: { mode: "unauthenticated" },
  };
}

/** Lightweight sliding-window rate limiter keyed by route group + caller identity/IP. */
export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
  ) {}

  allow(key: string, now = Date.now()): { allowed: boolean; retryAfterMs: number } {
    if (this.maxRequests <= 0) return { allowed: true, retryAfterMs: 0 };
    const cutoff = now - this.windowMs;
    const bucket = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);
    if (bucket.length >= this.maxRequests) {
      this.hits.set(key, bucket);
      return {
        allowed: false,
        retryAfterMs: Math.max(100, bucket[0]! + this.windowMs - now),
      };
    }
    bucket.push(now);
    this.hits.set(key, bucket);
    if (this.hits.size > 10_000) {
      for (const [entryKey, timestamps] of this.hits) {
        if (timestamps.every((ts) => ts <= cutoff)) {
          this.hits.delete(entryKey);
        }
      }
    }
    return { allowed: true, retryAfterMs: 0 };
  }
}
