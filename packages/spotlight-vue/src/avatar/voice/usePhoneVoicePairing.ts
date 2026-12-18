import { computed, onUnmounted, ref } from "vue";
import { getSpotlightHttp } from "../../plugin.js";
import { getSpotlightJson, postSpotlightJson } from "../../remote/serverJson.js";
import {
  createVoiceRemoteSession,
  pullVoiceRemoteUtterances,
  voiceRemotePageUrl,
} from "./phonePairing.js";

function parseVoiceRemoteSseFrames(buffer: string): {
  frames: Array<{ event: string; data: unknown }>;
  rest: string;
} {
  const chunks = buffer.split(/\n\n/u);
  const rest = chunks.pop() ?? "";
  const frames: Array<{ event: string; data: unknown }> = [];
  for (const chunk of chunks) {
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of chunk.split(/\n/u)) {
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    const raw = dataLines.join("\n").trim();
    if (!raw) continue;
    try {
      frames.push({ event: eventName, data: JSON.parse(raw) });
    } catch {
      // ignore malformed SSE frame
    }
  }
  return { frames, rest };
}

export function usePhoneVoicePairing(options: {
  enabled: boolean;
  onUtterance: (text: string) => Promise<void>;
}) {
  const token = ref("");
  const remotePagePath = ref("");
  const pairUrl = ref("");
  const qrSvg = ref("");
  const qrReady = ref(false);
  const phoneConnected = ref(false);
  const pairError = ref("");
  const panelOpen = ref(false);
  let pollTimer: number | null = null;
  let sseController: AbortController | null = null;
  let sseConnectedToken = "";
  let sseActive = false;
  let expiresAt = 0;
  let checking: Promise<void> | null = null;
  let draining = false;
  let disposed = false;
  const handledUtteranceIds = new Set<string>();

  const canShow = computed(() => options.enabled);

  function safeSpotlightHttp() {
    try {
      return getSpotlightHttp();
    } catch {
      return null;
    }
  }

  function stopPolling() {
    if (pollTimer != null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function stopSse() {
    if (sseController) {
      sseController.abort();
      sseController = null;
    }
    sseConnectedToken = "";
    sseActive = false;
  }

  async function deliverUtterance(id: string | undefined, text: string) {
    const clean = text.trim();
    if (!clean || disposed) return;
    if (id) {
      if (handledUtteranceIds.has(id)) return;
      handledUtteranceIds.add(id);
      if (handledUtteranceIds.size > 200) {
        const first = handledUtteranceIds.values().next().value;
        if (first) handledUtteranceIds.delete(first);
      }
    }
    await options.onUtterance(clean);
  }

  async function renderPairQr() {
    if (!token.value) return;
    const http = safeSpotlightHttp();
    const targetUrl = voiceRemotePageUrl(
      token.value,
      window.location,
      remotePagePath.value
        ? {
            serverBase: http?.getBase(),
            remotePagePath: remotePagePath.value,
          }
        : undefined,
    );
    pairUrl.value = targetUrl;
    try {
      const { renderSVG } = await import("uqr");
      qrSvg.value = renderSVG(targetUrl, {
        border: 2,
        ecc: "M",
        pixelSize: 4,
        blackColor: "#0f172a",
        whiteColor: "#ffffff",
      });
    } catch {
      qrSvg.value = "";
    }
  }

  function startSseForToken(activeToken: string) {
    if (disposed || !activeToken || typeof fetch !== "function") return;
    if (sseConnectedToken === activeToken && sseController) return;
    const http = safeSpotlightHttp();
    if (!http) return;
    stopSse();
    const controller = new AbortController();
    sseController = controller;
    sseConnectedToken = activeToken;

    void (async () => {
      try {
        const headers = await http.resolveHeaders();
        const res = await fetch(
          `${http.getBase()}/v1/voice-remote/sessions/${encodeURIComponent(activeToken)}/events`,
          { headers, signal: controller.signal },
        );
        if (!res.ok || !res.body) {
          sseActive = false;
          return;
        }
        sseActive = true;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        try {
          while (!controller.signal.aborted && !disposed) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const parsed = parseVoiceRemoteSseFrames(buffer);
            buffer = parsed.rest;
            for (const frame of parsed.frames) {
              const payload =
                frame.data && typeof frame.data === "object"
                  ? (frame.data as Record<string, unknown>)
                  : null;
              const eventKind =
                typeof payload?.type === "string" ? payload.type : frame.event;
              if (eventKind === "status" && payload) {
                const statusData = payload as {
                  phoneConnected?: boolean;
                  expiresAt?: number;
                };
                if (typeof statusData.phoneConnected === "boolean") {
                  phoneConnected.value = statusData.phoneConnected;
                }
                if (typeof statusData.expiresAt === "number") {
                  expiresAt = statusData.expiresAt;
                }
              } else if (eventKind === "utterance" && payload) {
                const nested =
                  payload.utterance && typeof payload.utterance === "object"
                    ? (payload.utterance as { id?: string; text?: string })
                    : (payload as { id?: string; text?: string });
                if (typeof nested.text === "string") {
                  await deliverUtterance(nested.id, nested.text);
                }
              }
            }
          }
        } finally {
          reader.releaseLock();
        }
      } catch {
        // Polling fallback remains active when SSE disconnects or is unsupported.
      } finally {
        if (sseController === controller) {
          sseController = null;
          sseConnectedToken = "";
          sseActive = false;
        }
      }
    })();
  }

  async function refreshSession() {
    try {
      if (token.value) {
        const current = await getSpotlightJson<{
          expiresAt: number;
          phoneConnected: boolean;
        }>(`/v1/voice-remote/sessions/${encodeURIComponent(token.value)}`).catch(
          (error: { code?: string; status?: number }) => {
            if (error.code === "VOICE_REMOTE_EXPIRED" || error.status === 404) {
              return null;
            }
            throw error;
          },
        );
        if (disposed) return;
        phoneConnected.value = Boolean(current?.phoneConnected);
        expiresAt = current?.expiresAt ?? 0;
        if (!current || expiresAt <= Date.now() + 5_000) {
          stopSse();
          token.value = "";
          qrReady.value = false;
        }
      }
      if (!token.value) {
        if (!panelOpen.value) return;
        const created = await createVoiceRemoteSession(postSpotlightJson);
        if (disposed) return;
        if (created.expiresAt <= Date.now() + 5_000) {
          throw new Error("Spotlight 返回的配对码已失效，请重试。");
        }
        token.value = created.token;
        remotePagePath.value = created.remotePagePath ?? "";
        expiresAt = created.expiresAt;
        phoneConnected.value = false;
        renderPairQr();
      }
      qrReady.value = true;
      pairError.value = "";
      startSseForToken(token.value);
    } catch (error) {
      if (!panelOpen.value || disposed) return;
      qrReady.value = false;
      pairError.value =
        error instanceof Error ? error.message : "无法创建手机配对。";
    }
  }

  function ensureSession(): Promise<void> {
    if (disposed || typeof window === "undefined") return Promise.resolve();
    if (window.location.pathname.includes("voice-remote")) return Promise.resolve();
    if (expiresAt <= Date.now() + 5_000) qrReady.value = false;
    checking ??= refreshSession().finally(() => {
      checking = null;
    });
    return checking;
  }

  async function poll() {
    if (!token.value && !panelOpen.value) return;
    if (sseActive && token.value && expiresAt > Date.now() + 15_000) {
      // SSE push stream is healthy and session has plenty of TTL left.
      return;
    }
    await ensureSession();
    if (disposed || draining || !token.value || !qrReady.value) return;
    if (sseActive) return;
    draining = true;
    try {
      const pending = await pullVoiceRemoteUtterances(token.value, getSpotlightJson);
      for (const utterance of pending) {
        if (disposed) break;
        if (utterance.text?.trim()) {
          await deliverUtterance(utterance.id, utterance.text);
        }
      }
    } catch {
      // A later poll can recover after a brief network interruption.
    } finally {
      draining = false;
    }
  }

  function startPolling() {
    if (pollTimer != null || typeof window === "undefined") return;
    pollTimer = window.setInterval(() => void poll(), 1200);
  }

  function openPanel() {
    qrReady.value = false;
    pairError.value = "";
    panelOpen.value = true;
    startPolling();
    void ensureSession();
  }

  function closePanel() {
    panelOpen.value = false;
  }

  function clearPairError() {
    pairError.value = "";
  }

  function revalidateVisibleQr() {
    if (!panelOpen.value || document.visibilityState !== "visible") return;
    qrReady.value = false;
    void ensureSession();
  }

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", revalidateVisibleQr);
  }

  onUnmounted(() => {
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", revalidateVisibleQr);
    }
    disposed = true;
    stopSse();
    stopPolling();
  });

  return {
    canShow,
    pairUrl: computed(() => qrReady.value ? pairUrl.value : ""),
    qrSvg: computed(() => qrReady.value ? qrSvg.value : ""),
    phoneConnected,
    pairError,
    panelOpen,
    openPanel,
    closePanel,
    clearPairError,
    startPolling,
    ensureSession,
  };
}
