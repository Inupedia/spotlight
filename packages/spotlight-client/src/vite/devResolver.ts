import { existsSync } from "node:fs";
import { resolve } from "node:path";

export interface ResolveSpotlightDevAliasesOptions {
  /** Absolute or relative path to the local `inupedia-spotlight` checkout (or `SPOTLIGHT_SDK_ROOT` env). */
  sdkRoot?: string;
}

/**
 * Unified local-SDK development resolver helper shared by host Vite, Vitest, and
 * TypeScript configs (T08 / T14) so consumers never hand-maintain brittle internal `dist/` alias maps.
 */
export function resolveSpotlightDevAliases(
  options: ResolveSpotlightDevAliasesOptions = {},
): Record<string, string> {
  const rawRoot =
    options.sdkRoot?.trim() ||
    process.env.SPOTLIGHT_SDK_ROOT?.trim() ||
    process.env.SPOTLIGHT_SDK_DIR?.trim();
  if (!rawRoot) return {};
  const sdkRoot = resolve(rawRoot);
  const packagesDir = resolve(sdkRoot, "packages");
  if (!existsSync(packagesDir)) return {};

  const candidates: Array<[string, string]> = [
    ["@inupedia/spotlight/core", resolve(packagesDir, "spotlight/dist/core.js")],
    ["@inupedia/spotlight/vue", resolve(packagesDir, "spotlight/dist/vue.js")],
    ["@inupedia/spotlight/react", resolve(packagesDir, "spotlight/dist/react.js")],
    ["@inupedia/spotlight/vanilla", resolve(packagesDir, "spotlight/dist/vanilla.js")],
    ["@inupedia/spotlight/ui", resolve(packagesDir, "spotlight/dist/ui.js")],
    ["@inupedia/spotlight/plugins/voice", resolve(packagesDir, "spotlight/dist/plugins/voice.js")],
    ["@inupedia/spotlight/plugins/avatar", resolve(packagesDir, "spotlight/dist/plugins/avatar.js")],
    ["@inupedia/spotlight/vite", resolve(packagesDir, "spotlight/dist/vite.js")],
    ["@inupedia/spotlight/node", resolve(packagesDir, "spotlight/dist/node.js")],
    ["@inupedia/spotlight/protocol", resolve(packagesDir, "spotlight/dist/protocol.js")],
    ["@inupedia/spotlight/style.css", resolve(packagesDir, "spotlight/dist/style.css")],
    ["@inupedia/spotlight", resolve(packagesDir, "spotlight/dist/index.js")],
  ];

  const aliases: Record<string, string> = {};
  for (const [specifier, target] of candidates) {
    if (existsSync(target)) {
      aliases[specifier] = target;
    }
  }
  return aliases;
}
