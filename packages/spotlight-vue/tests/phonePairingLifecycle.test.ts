import { describe, expect, it, vi } from "vitest";
import { usePhoneVoicePairing } from "../src/avatar/voice/usePhoneVoicePairing.js";
import { getSpotlightJson, postSpotlightJson } from "../src/remote/serverJson.js";

vi.mock("vue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue")>()),
  onUnmounted: vi.fn(),
}));

vi.mock("../src/remote/serverJson.js", () => ({
  getSpotlightJson: vi.fn(),
  postSpotlightJson: vi.fn(),
}));

describe("phone pairing lifecycle", () => {
  it("withholds a cached QR during validation and replaces an invalid session", async () => {
    const future = Date.now() + 900_000;
    vi.mocked(postSpotlightJson)
      .mockResolvedValueOnce({ token: "first", expiresAt: future })
      .mockResolvedValueOnce({ token: "replacement", expiresAt: future });
    vi.stubGlobal("window", {
      location: { origin: "https://map.example", pathname: "/map/" },
      setInterval: vi.fn(() => 1),
    });
    try {
      const pairing = usePhoneVoicePairing({
        enabled: true,
        onUtterance: vi.fn(),
      });
      pairing.openPanel();
      await pairing.ensureSession();
      expect(pairing.pairUrl.value).toContain("p=first");
      pairing.closePanel();
      vi.mocked(getSpotlightJson).mockRejectedValueOnce({ status: 404 });
      pairing.openPanel();
      expect(pairing.pairUrl.value).toBe("");
      expect(pairing.qrSvg.value).toBe("");
      await pairing.ensureSession();
      expect(pairing.pairUrl.value).toContain("p=replacement");
      expect(getSpotlightJson).toHaveBeenCalledWith("/v1/voice-remote/sessions/first");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
