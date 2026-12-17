export function isWeChatInAppBrowser(userAgent = ""): boolean {
  return /MicroMessenger|wxwork/i.test(userAgent);
}

/** Host app directory. Library builds freeze import.meta.env.BASE_URL as "/". */
export function voiceRemotePageDirectory(pathname: string): string {
  const withoutIndex = pathname.replace(/\/index\.html$/i, "/");
  if (withoutIndex.endsWith("/")) return withoutIndex || "/";
  const last = withoutIndex.split("/").pop() ?? "";
  if (last.includes(".")) {
    const slash = withoutIndex.lastIndexOf("/");
    return slash >= 0 ? withoutIndex.slice(0, slash + 1) : "/";
  }
  return `${withoutIndex}/`;
}

export interface VoiceRemoteUrlOptions {
  /** Base URL of Spotlight Server (e.g. "/spotlight-api" or "https://host/spotlight-api"). */
  serverBase?: string;
  /** Server-hosted mobile remote path (e.g. "/voice-remote") returned on session creation. */
  remotePagePath?: string;
}

/**
 * Phone remote URL. When the server advertises a hosted `remotePagePath`
 * (e.g. `/voice-remote`), builds the URL under the Spotlight Server base so
 * host apps do not need a separate multi-page build entry. Falls back to the
 * legacy host-side `voice-remote.html` URL when omitted.
 */
export function voiceRemotePageUrl(
  token: string,
  location: Pick<Location, "origin" | "pathname"> = window.location,
  options?: VoiceRemoteUrlOptions,
): string {
  const remotePath = options?.remotePagePath?.trim().split("?", 1)[0];
  if (remotePath) {
    const cleanPath = remotePath.startsWith("/") ? remotePath : `/${remotePath}`;
    const base = options?.serverBase?.trim().replace(/\/$/u, "") ?? "";
    let url: URL;
    if (/^https?:\/\//i.test(base)) {
      url = new URL(`${base}${cleanPath}`);
    } else if (base.startsWith("/")) {
      url = new URL(`${base}${cleanPath}`, location.origin);
    } else {
      url = new URL(cleanPath, location.origin);
    }
    url.searchParams.set("p", token);
    return url.toString();
  }
  const url = new URL(
    `${voiceRemotePageDirectory(location.pathname)}voice-remote.html`,
    location.origin,
  );
  url.searchParams.set("p", token);
  return url.toString();
}

export async function createVoiceRemoteSession(
  postJson: <T>(path: string, body: unknown) => Promise<T>,
): Promise<{ token: string; expiresAt: number; remotePagePath?: string }> {
  const payload = await postJson<unknown>("/v1/voice-remote/sessions", {});
  const token =
    payload && typeof payload === "object" && "token" in payload &&
    typeof payload.token === "string"
      ? payload.token.trim()
      : "";
  if (!token) {
    throw new Error("Spotlight 没有返回手机配对码，请检查连接后重试。");
  }
  const expiresAt =
    payload && typeof payload === "object" && "expiresAt" in payload &&
    typeof payload.expiresAt === "number"
      ? payload.expiresAt
      : 0;
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) {
    throw new Error("Spotlight 没有返回有效的配对期限，请重试。");
  }
  const remotePagePath =
    payload &&
    typeof payload === "object" &&
    "remotePagePath" in payload &&
    typeof payload.remotePagePath === "string" &&
    payload.remotePagePath.trim()
      ? payload.remotePagePath.trim()
      : undefined;
  return remotePagePath
    ? { token, expiresAt, remotePagePath }
    : { token, expiresAt };
}

export async function pullVoiceRemoteUtterances(
  token: string,
  getJson: <T>(path: string) => Promise<T>,
): Promise<Array<{ id: string; text: string }>> {
  const payload = await getJson<{ utterances?: Array<{ id: string; text: string }> }>(
    `/v1/voice-remote/sessions/${encodeURIComponent(token)}/pending`,
  );
  return payload.utterances ?? [];
}
