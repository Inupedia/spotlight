import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SpotlightDurableState } from "../src/durableState.js";

describe("SpotlightDurableState (SQLite WAL control plane)", () => {
  it("restores capability snapshots, Threads, canonical events, and completed Turns", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "spotlight-state-"));
    const first = new SpotlightDurableState(stateDir);
    const capability = first.createCapability({
      projectId: "demo",
      manifest: {
        protocolVersion: "spotlight.capabilities/1",
        projectId: "demo",
        frontendBuildId: "sha",
        manifestDigest: "digest",
        tools: [],
      },
      registrations: [],
      skills: [],
    });
    first.createThread("demo", "thread-1", "user-a");
    first.startTurn(
      {
        id: "turn-1",
        threadId: "thread-1",
        request: { projectId: "demo", userQuestion: "hello" },
        startedAt: 1,
        status: "in_progress",
        events: [],
      },
      "user-a",
    );
    first.appendTurnEvent("turn-1", { type: "assistant_response", content: "ok" });
    first.appendCanonicalTurnEvent("turn-1", {
      type: "item.completed",
      at: 2,
      seq: 2,
      threadId: "thread-1",
      turnId: "turn-1",
      item: {
        id: "message:turn-1",
        type: "agent_message",
        text: "ok",
        status: "completed",
        startedAt: 2,
        completedAt: 2,
      },
    });
    first.finishTurn("turn-1", "completed", "ok");
    first.close();

    const restored = new SpotlightDurableState(stateDir);
    try {
      expect(existsSync(join(stateDir, "spotlight-state.sqlite"))).toBe(true);
      expect(restored.isHealthy()).toBe(true);
      expect(restored.getCapability(capability.id)?.manifestDigest).toBe("digest");
      expect(restored.getThread("thread-1", "user-a")?.status).toBe("idle");
      expect(restored.getThread("thread-1", "user-b")).toBeNull();
      expect(restored.listThreads("demo", false, "user-a")).toHaveLength(1);
      expect(restored.listThreads("demo", false, "user-b")).toHaveLength(0);
      expect(restored.getTurn("turn-1")).toMatchObject({
        status: "completed",
        finalResponse: "ok",
        events: [{ type: "assistant_response", content: "ok" }],
      });
      expect(restored.getCanonicalTurnEvents("turn-1", 0)).toHaveLength(1);
    } finally {
      restored.close();
    }
  });

  it("migrates legacy spotlight-state.json automatically and recovers zombie in_progress turns on restart", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "spotlight-legacy-"));
    writeFileSync(
      join(stateDir, "spotlight-state.json"),
      JSON.stringify({
        schemaVersion: 1,
        capabilities: {},
        threads: {
          "t-zombie": {
            thread: {
              id: "t-zombie",
              projectId: "demo",
              status: "running",
              createdAt: 100,
              updatedAt: 100,
            },
            turnIds: ["turn-zombie"],
          },
        },
        turns: {
          "turn-zombie": {
            id: "turn-zombie",
            threadId: "t-zombie",
            request: { projectId: "demo", userQuestion: "interrupted" },
            startedAt: 100,
            status: "in_progress",
            events: [],
          },
        },
      }),
      "utf8",
    );

    const restored = new SpotlightDurableState(stateDir);
    try {
      expect(restored.getThread("t-zombie")?.status).toBe("idle");
      expect(restored.getTurn("turn-zombie")?.status).toBe("interrupted");
      const canonical = restored.getCanonicalTurnEvents("turn-zombie", 0);
      expect(canonical.at(-1)).toMatchObject({
        type: "turn.failed",
        error: { code: "SERVER_RESTARTED" },
      });
    } finally {
      restored.close();
    }
  });

  it("tracks call-bound tool approvals and rejects mismatched input digests", () => {
    const state = new SpotlightDurableState();
    try {
      state.recordToolApprovalPending({
        turnId: "turn-1",
        correlationId: "corr-1",
        toolName: "deleteOrder",
        inputDigest: "sha256:aaa",
      });
      expect(() =>
        state.decideToolApproval({
          turnId: "turn-1",
          correlationId: "corr-1",
          approved: true,
          inputDigest: "sha256:bbb",
        }),
      ).toThrow("APPROVAL_INPUT_DIGEST_MISMATCH");

      const decided = state.decideToolApproval({
        turnId: "turn-1",
        correlationId: "corr-1",
        approved: true,
        inputDigest: "sha256:aaa",
        decidedBy: "user-1",
      });
      expect(decided).toMatchObject({
        status: "approved",
        decidedBy: "user-1",
      });
    } finally {
      state.close();
    }
  });
});
