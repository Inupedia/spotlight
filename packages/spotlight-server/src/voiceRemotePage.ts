/**
 * Self-contained mobile voice remote page hosted directly by Spotlight Server
 * at `GET /voice-remote?p=<token>`. Eliminates the need for host frontend apps
 * to maintain a second HTML entrypoint, custom bundler exclusions, or 600+ lines
 * of duplicated phone UI boilerplate.
 */
export function renderVoiceRemoteHtml(projectId: string): string {
  const safeProject = projectId
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover" />
  <title>Spotlight 手机语音遥控器</title>
  <style>
    :root {
      color-scheme: dark;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100dvh;
      background: radial-gradient(circle at top, #182338 0%, #0b0f18 65%);
      color: #f3f6fb;
      display: flex;
      justify-content: center;
      padding: 20px 16px 32px;
    }
    .remote { width: 100%; max-width: 440px; display: flex; flex-direction: column; gap: 16px; }
    .header { display: flex; flex-direction: column; gap: 4px; }
    .kicker { margin: 0; font-size: 12px; letter-spacing: 0.14em; text-transform: uppercase; color: #7dd3fc; }
    h1 { margin: 0; font-size: 24px; font-weight: 650; }
    .hint { margin: 0; font-size: 13px; color: #9aa7bd; }
    .card {
      background: rgba(255, 255, 255, 0.06);
      border: 1px solid rgba(255, 255, 255, 0.12);
      border-radius: 18px;
      padding: 18px;
      display: flex;
      flex-direction: column;
      gap: 14px;
      backdrop-filter: blur(12px);
    }
    .card.warn { border-color: rgba(251, 191, 36, 0.45); background: rgba(251, 191, 36, 0.08); }
    .status { margin: 0; font-size: 14px; color: #cbd5e1; text-align: center; }
    .status[data-state="ready"] { color: #86efac; }
    .status[data-state="recording"] { color: #fda4af; }
    .mic {
      height: 112px;
      border-radius: 999px;
      border: 1px solid rgba(125, 211, 252, 0.4);
      background: linear-gradient(135deg, #0ea5e9, #2563eb);
      color: #fff;
      font-size: 18px;
      font-weight: 600;
      cursor: pointer;
      transition: transform 0.12s ease, opacity 0.15s ease;
    }
    .mic.recording { background: linear-gradient(135deg, #ef4444, #e11d48); transform: scale(0.98); }
    .mic:disabled { opacity: 0.45; cursor: not-allowed; }
    .heard {
      margin: 0;
      padding: 10px 12px;
      border-radius: 12px;
      background: rgba(34, 197, 94, 0.12);
      border: 1px solid rgba(34, 197, 94, 0.3);
      font-size: 14px;
      color: #dcfce7;
    }
    label { display: flex; flex-direction: column; gap: 6px; font-size: 13px; color: #9aa7bd; }
    textarea {
      width: 100%;
      border-radius: 12px;
      border: 1px solid rgba(255, 255, 255, 0.16);
      background: rgba(15, 23, 42, 0.72);
      color: #f8fafc;
      padding: 10px 12px;
      font-size: 15px;
      resize: vertical;
    }
    .send {
      height: 44px;
      border-radius: 12px;
      border: 0;
      background: #e2e8f0;
      color: #0f172a;
      font-size: 15px;
      font-weight: 600;
      cursor: pointer;
    }
    .send:disabled { opacity: 0.45; cursor: not-allowed; }
    .error {
      margin: 0;
      padding: 10px 12px;
      border-radius: 12px;
      background: rgba(239, 68, 68, 0.14);
      border: 1px solid rgba(239, 68, 68, 0.4);
      color: #fecaca;
      font-size: 13px;
    }
    .hidden { display: none; }
  </style>
</head>
<body>
  <main class="remote">
    <header class="header">
      <p class="kicker">Spotlight · ${safeProject}</p>
      <h1>手机语音遥控器</h1>
      <p class="hint">对着手机说话或打字，大屏将实时收到指令并执行。</p>
    </header>

    <section id="wechat-card" class="card warn hidden">
      <strong>微信内无法直接调用麦克风</strong>
      <p class="hint">请点击右上角「在浏览器中打开」，或直接使用下方文字输入框发送到大屏。</p>
    </section>

    <section id="missing-card" class="card warn hidden">
      <strong>缺少配对参数</strong>
      <p class="hint">请回到大屏重新扫码打开遥控器。</p>
    </section>

    <section id="expired-card" class="card warn hidden">
      <strong>配对已过期</strong>
      <p class="hint">请回到大屏重新生成配对二维码。</p>
    </section>

    <section id="main-card" class="card hidden">
      <p id="status" class="status" data-state="busy">正在连接大屏…</p>
      <button id="mic-btn" type="button" class="mic" disabled>点击说话</button>
      <p id="heard" class="heard hidden"></p>
      <label>
        或直接打字发送
        <textarea id="typed" rows="3" placeholder="例如：查看现场管理总览"></textarea>
      </label>
      <button id="send-btn" type="button" class="send" disabled>发送到大屏</button>
      <p id="error" class="error hidden"></p>
    </section>
  </main>

  <script type="module">
    const params = new URLSearchParams(window.location.search);
    const token = (params.get("p") || "").trim();
    const wechat = /MicroMessenger|wxwork/i.test(navigator.userAgent);
    // Resolve API base relative to where /voice-remote is mounted (works behind reverse proxies too).
    const base = window.location.pathname.replace(/\\/(?:v1\\/voice-remote\\/page|voice-remote)\\/?$/u, "");

    const $ = (id) => document.getElementById(id);
    const statusEl = $("status");
    const micBtn = $("mic-btn");
    const heardEl = $("heard");
    const typedEl = $("typed");
    const sendBtn = $("send-btn");
    const errorEl = $("error");

    if (wechat) $("wechat-card").classList.remove("hidden");

    let ready = false;
    let recording = false;
    let busy = false;
    let mediaRecorder = null;
    let mediaStream = null;
    let chunks = [];

    function showError(msg) {
      errorEl.textContent = msg || "";
      errorEl.classList.toggle("hidden", !msg);
    }

    function syncUi() {
      sendBtn.disabled = !ready || busy || !typedEl.value.trim();
      micBtn.disabled = !ready || busy || wechat;
      micBtn.classList.toggle("recording", recording);
      micBtn.textContent = recording ? "点击发送" : busy ? "请稍候…" : "点击说话";
      statusEl.dataset.state = recording ? "recording" : ready && !busy ? "ready" : "busy";
      statusEl.textContent = !ready
        ? "正在连接大屏…"
        : recording
          ? "正在录音，再点一次发送"
          : busy
            ? "正在发送到大屏…"
            : "已连接大屏，点击说话或输入发送";
    }

    async function api(path, init) {
      const res = await fetch(base + path, {
        ...init,
        headers: { "Content-Type": "application/json", ...(init?.headers || {}) },
      });
      const text = await res.text();
      const data = text ? JSON.parse(text) : {};
      if (!res.ok) {
        const err = new Error(data?.error?.message || "请求失败 (" + res.status + ")");
        err.code = data?.error?.code;
        throw err;
      }
      return data;
    }

    async function heartbeat() {
      try {
        await api("/v1/voice-remote/sessions/" + encodeURIComponent(token) + "/heartbeat", {
          method: "POST",
          body: "{}",
        });
        ready = true;
        showError("");
        syncUi();
      } catch (err) {
        if (err.code === "VOICE_REMOTE_EXPIRED") {
          ready = false;
          $("main-card").classList.add("hidden");
          $("expired-card").classList.remove("hidden");
          return;
        }
        ready = false;
        showError(err.message || "暂时无法连接大屏");
        syncUi();
      }
    }

    function blobToBase64(blob) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const s = String(reader.result || "");
          const i = s.indexOf(",");
          resolve(i >= 0 ? s.slice(i + 1) : s);
        };
        reader.onerror = () => reject(new Error("无法读取录音"));
        reader.readAsDataURL(blob);
      });
    }

    async function sendText() {
      const text = typedEl.value.trim();
      if (!text || !ready || busy) return;
      busy = true;
      showError("");
      syncUi();
      try {
        const res = await api("/v1/voice-remote/sessions/" + encodeURIComponent(token) + "/utterance", {
          method: "POST",
          body: JSON.stringify({ text }),
        });
        typedEl.value = "";
        heardEl.textContent = "大屏收到：" + res.text;
        heardEl.classList.remove("hidden");
      } catch (err) {
        showError(err.message || "发送失败");
      } finally {
        busy = false;
        syncUi();
      }
    }

    async function toggleMic() {
      if (!ready || busy) return;
      showError("");
      if (!recording) {
        try {
          if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
            throw new Error("当前浏览器不支持录音，请改用打字发送。");
          }
          mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
          chunks = [];
          const mimeType = ["audio/ogg;codecs=opus", "audio/webm;codecs=opus", "audio/webm", "audio/mp4"]
            .find((t) => MediaRecorder.isTypeSupported(t));
          mediaRecorder = mimeType ? new MediaRecorder(mediaStream, { mimeType }) : new MediaRecorder(mediaStream);
          mediaRecorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
          mediaRecorder.start();
          recording = true;
          syncUi();
        } catch (err) {
          showError(err.message || "无法打开麦克风");
        }
        return;
      }

      busy = true;
      syncUi();
      try {
        const rec = mediaRecorder;
        const blob = await new Promise((resolve, reject) => {
          rec.onerror = () => reject(new Error("录音失败"));
          rec.onstop = () => resolve(new Blob(chunks, { type: rec.mimeType || "audio/webm" }));
          rec.stop();
        });
        mediaStream?.getTracks().forEach((t) => t.stop());
        mediaRecorder = null;
        mediaStream = null;
        recording = false;
        const res = await api("/v1/voice-remote/sessions/" + encodeURIComponent(token) + "/utterance", {
          method: "POST",
          body: JSON.stringify({
            file: await blobToBase64(blob),
            mimeType: blob.type || "audio/webm",
            filename: "phone-recording.webm",
          }),
        });
        heardEl.textContent = "大屏收到：" + res.text;
        heardEl.classList.remove("hidden");
      } catch (err) {
        recording = false;
        showError(err.message || "识别失败");
      } finally {
        busy = false;
        syncUi();
      }
    }

    typedEl.addEventListener("input", syncUi);
    sendBtn.addEventListener("click", sendText);
    micBtn.addEventListener("click", toggleMic);

    if (!token) {
      $("missing-card").classList.remove("hidden");
    } else {
      $("main-card").classList.remove("hidden");
      syncUi();
      await heartbeat();
      setInterval(heartbeat, 15000);
    }
  </script>
</body>
</html>`;
}
