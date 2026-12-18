import {
  deriveToolTier,
  isToolTierReplaySafe,
  type CreateRunRequest,
  type FrontendToolDescriptorV1,
  type ToolTierV1,
} from "@inupedia/spotlight-protocol";

export function isMemoryReadEnabled(request: CreateRunRequest): boolean {
  if (request.memoryRefreshRequested === true) return false;
  const session = request.sessionState as
    | (CreateRunRequest["sessionState"] & { memoryReadEnabled?: unknown })
    | undefined;
  if (!session) return true;
  if (typeof session.memoryEnabled === "boolean") return session.memoryEnabled;
  if (typeof session.memoryReadEnabled === "boolean") {
    return session.memoryReadEnabled;
  }
  return true;
}

export function clientToolTier(tool: FrontendToolDescriptorV1): ToolTierV1 {
  return deriveToolTier(tool);
}

/** Mutations are accepted only when explicitly marked for confirmation. */
export function isDispatchableClientTool(
  tool: FrontendToolDescriptorV1,
): boolean {
  return (
    isToolTierReplaySafe(clientToolTier(tool)) ||
    tool.requiresConfirmation === true
  );
}

export class UnsupportedToolTierError extends Error {
  constructor(readonly tools: Array<{ name: string; tier: ToolTierV1 }>) {
    super(
      [
        `Cannot register ${tools.length} capability(ies) at the "mutate" tier: ${tools
          .map((tool) => tool.name)
          .join(", ")}.`,
        "A mutate capability changes an external system, so a lost result is not safely replayable.",
        "Non-replayable mutations must declare requiresConfirmation: true.",
      ].join(" "),
    );
    this.name = "UnsupportedToolTierError";
  }
}

/**
 * Registration-time gate. Non-replayable Tools must be explicit approval
 * boundaries; the runtime dispatches those at most once.
 */
export function assertRegisterableClientTools(
  tools: readonly FrontendToolDescriptorV1[],
): void {
  const rejected = tools
    .filter(
      (tool) =>
        !isToolTierReplaySafe(clientToolTier(tool)) &&
        tool.requiresConfirmation !== true,
    )
    .map((tool) => ({ name: tool.name, tier: clientToolTier(tool) }));
  if (rejected.length > 0) throw new UnsupportedToolTierError(rejected);
}

export function assertServerToolMetadata(tool: {
  name: string;
  metadata?: unknown;
}): void {
  const metadata = tool.metadata as Record<string, unknown> | undefined;
  if (
    !metadata ||
    !["knowledge", "web", "project"].includes(String(metadata.domain)) ||
    !["read", "write", "external"].includes(String(metadata.effect)) ||
    !["low", "medium", "high"].includes(String(metadata.risk))
  ) {
    throw new Error(
      `Server tool ${tool.name} must declare valid domain/effect/risk metadata`,
    );
  }
}
