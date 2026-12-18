import {
  deriveToolTier,
  isToolTierReplaySafe,
  type FrontendToolDescriptorV1,
} from "@inupedia/spotlight-protocol";
import { assertRegisterableClientTools } from "./safety.js";

export class UntrustedDynamicToolError extends Error {
  readonly code = "UNTRUSTED_DYNAMIC_TOOL";

  constructor(readonly tools: string[]) {
    super(
      `Dynamic activeTools contains tool(s) not present in the trusted capability manifest: ${tools.join(", ")}`,
    );
    this.name = "UntrustedDynamicToolError";
  }
}

export interface ResolveTrustedToolsOptions {
  /** Authoritative tool descriptors from `/v1/initialize` or build-pinned `clientToolManifest`. */
  trustedTools: ReadonlyMap<string, FrontendToolDescriptorV1>;
  /** Runtime active tool descriptors reported by the browser for this turn or step. */
  activeTools: readonly FrontendToolDescriptorV1[];
  /**
   * When true (and `trustedTools` is non-empty), reject any runtime `activeTools`
   * entry whose name was not declared in `trustedTools`.
   */
  enforceTrustedManifest?: boolean;
}

function isSafeRouterSchemaRefresh(
  trusted: FrontendToolDescriptorV1,
  incoming: FrontendToolDescriptorV1,
): boolean {
  if (trusted.name !== "navigateToRoute") return false;
  return (
    isToolTierReplaySafe(deriveToolTier(trusted)) &&
    trusted.requiresConfirmation !== true &&
    trusted.riskLevel !== "high" &&
    trusted.sideEffect !== "external" &&
    incoming.sideEffect !== "external"
  );
}

/**
 * Reconciles runtime `activeTools` against the build/session `trustedTools` manifest.
 *
 * Security invariants:
 * 1. A runtime `activeTools` update can NEVER downgrade `tier`, `sideEffect`,
 *    `riskLevel`, `requiresConfirmation`, or `replayPolicy` of a tool declared
 *    in `trustedTools`, nor tamper with its `inputSchema` (except safe dynamic
 *    route enum refresh on `navigateToRoute`).
 * 2. When `enforceTrustedManifest` is enabled, unknown tools not in `trustedTools`
 *    are rejected with `UntrustedDynamicToolError`.
 * 3. Every accepted tool still passes `assertRegisterableClientTools` (non-replayable
 *    `mutate` tools without `requiresConfirmation: true` are always rejected).
 */
export function resolveTrustedActiveTools(
  options: ResolveTrustedToolsOptions,
): FrontendToolDescriptorV1[] {
  const { trustedTools, activeTools, enforceTrustedManifest = false } = options;
  const resolved: FrontendToolDescriptorV1[] = [];
  const untrustedNames: string[] = [];

  for (const incoming of activeTools) {
    const pinned = trustedTools.get(incoming.name);
    if (pinned) {
      if (isSafeRouterSchemaRefresh(pinned, incoming)) {
        resolved.push({
          ...pinned,
          description: incoming.description || pinned.description,
          inputSchema: incoming.inputSchema ?? pinned.inputSchema,
          deferLoading: false,
        });
      } else {
        resolved.push({
          ...pinned,
          deferLoading: false,
        });
      }
      continue;
    }

    if (enforceTrustedManifest && trustedTools.size > 0) {
      untrustedNames.push(incoming.name);
      continue;
    }

    resolved.push(incoming);
  }

  if (untrustedNames.length > 0) {
    throw new UntrustedDynamicToolError(untrustedNames);
  }

  assertRegisterableClientTools(resolved);
  return resolved;
}
