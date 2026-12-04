import { computed, onUnmounted, ref } from "vue";
import { renderSVG } from "uqr";
import { getSpotlightJson, postSpotlightJson } from "../../remote/serverJson.js";
import {
  createVoiceRemoteSession,
  pullVoiceRemoteUtterances,
  voiceRemotePageUrl,
} from "./phonePairing.js";

export function usePhoneVoicePairing(options: {
  enabled: boolean;
  onUtterance: (text: string) => Promise<void>;
}) {
  const token = ref("");
  const pairUrl = ref("");
  const qrSvg = ref("");
  const qrReady = ref(false);
  const phoneConnected = ref(false);
  const pairError = ref("");
  const panelOpen = ref(false);
  let pollTimer: number | null = null;
  let expiresAt = 0;
  let checking: Promise<void> | null = null;
  let draining = false;
  let disposed = false;

  const canShow = computed(() => options.enabled);

  function stopPolling() {
    if (pollTimer != null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function renderPairQr() {
    if (!token.value) return;
    pairUrl.value = voiceRemotePageUrl(token.value);
    qrSvg.value = renderSVG(pairUrl.value, {
      border: 2,
      ecc: "M",
      pixelSize: 4,
      blackColor: "#0f172a",
      whiteColor: "#ffffff",
    });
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
        expiresAt = created.expiresAt;
        phoneConnected.value = false;
        renderPairQr();
      }
      qrReady.value = true;
      pairError.value = "";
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
    await ensureSession();
    if (disposed || draining || !token.value || !qrReady.value) return;
    draining = true;
    try {
      const pending = await pullVoiceRemoteUtterances(token.value, getSpotlightJson);
      for (const utterance of pending) {
        if (disposed) break;
        const text = utterance.text?.trim();
        if (text) await options.onUtterance(text);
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
