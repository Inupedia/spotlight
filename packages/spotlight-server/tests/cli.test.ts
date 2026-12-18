import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseCorsOrigin,
  resolveModelConfigs,
  resolveServerSecurityConfig,
} from "../src/cli.js";

describe("resolveModelConfigs", () => {
  it("uses SiliconFlow by default", () => {
    const resolved = resolveModelConfigs({
      SILICONFLOW_API_KEY: "sf-key",
      SILICONFLOW_API_BASE: "https://api.siliconflow.cn/v1",
      SILICONFLOW_MODEL: "Qwen/Qwen3-32B",
      QWEN_API_KEY: "expired-qwen-key",
      QWEN_API_BASE: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      QWEN_MODEL: "qwen-plus",
    });

    expect(resolved.modelConfig).toMatchObject({
      apiKey: "sf-key",
      baseURL: "https://api.siliconflow.cn/v1",
      model: "Qwen/Qwen3-32B",
    });
  });

  it("only uses Qwen when the provider is explicitly qwen", () => {
    const resolved = resolveModelConfigs({
      SPOTLIGHT_LLM_PROVIDER: "qwen",
      SILICONFLOW_API_KEY: "sf-key",
      QWEN_API_KEY: "qwen-key",
      QWEN_API_BASE: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      QWEN_MODEL: "qwen-plus",
    });

    expect(resolved.modelConfig.apiKey).toBe("qwen-key");
    expect(resolved.modelConfig.model).toBe("qwen-plus");
  });

  it("uses DeepSeek defaults when SPOTLIGHT_LLM_PROVIDER=deepseek", () => {
    const resolved = resolveModelConfigs({
      SPOTLIGHT_LLM_PROVIDER: "deepseek",
      DEEPSEEK_API_KEY: "deepseek-key",
    });

    expect(resolved.modelConfig).toMatchObject({
      apiKey: "deepseek-key",
      baseURL: "https://api.deepseek.com",
      model: "deepseek-flash",
    });
  });

  it("splits comma-separated CORS origins", () => {
    expect(
      parseCorsOrigin("http://localhost:3000, http://localhost:5173"),
    ).toEqual(["http://localhost:3000", "http://localhost:5173"]);
    expect(parseCorsOrigin("*")).toBe("*");
  });

  it("P0-1 & P0-3: defaults enforceServerApprovals=true in CLI when env is unset and loads server-pinned trusted manifest", async () => {
    // Unset env (standard Docker startup) MUST default to enforceServerApprovals: true
    const defaults = await resolveServerSecurityConfig({});
    expect(defaults.enforceServerApprovals).toBe(true);
    expect(defaults.enforceTrustedManifest).toBe(false);

    // Explicit opt-out works only when SPOTLIGHT_ENFORCE_SERVER_APPROVALS="false"
    const optedOut = await resolveServerSecurityConfig({
      SPOTLIGHT_ENFORCE_SERVER_APPROVALS: "false",
    });
    expect(optedOut.enforceServerApprovals).toBe(false);

    // Server-pinned manifest file automatically enables enforceTrustedManifest=true
    const dir = mkdtempSync(join(tmpdir(), "spotlight-cli-manifest-"));
    try {
      const manifestPath = join(dir, "spotlight-client-manifest.json");
      writeFileSync(
        manifestPath,
        JSON.stringify({
          protocolVersion: "spotlight.capabilities/1",
          projectId: "demo",
          frontendBuildId: "sha-1",
          manifestDigest: "d-1",
          tools: [],
        }),
        "utf8",
      );
      const pinned = await resolveServerSecurityConfig({
        SPOTLIGHT_TRUSTED_MANIFEST_PATH: manifestPath,
      });
      expect(pinned.enforceServerApprovals).toBe(true);
      expect(pinned.enforceTrustedManifest).toBe(true);
      expect(pinned.trustedToolManifest?.projectId).toBe("demo");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
