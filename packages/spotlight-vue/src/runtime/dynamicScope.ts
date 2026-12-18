import {
  getAutoDiscoveredTools,
  getClientToolDescriptor,
  type ClientTool,
} from "@inupedia/spotlight-client";
import type {
  AgentUiContext,
  FrontendToolDescriptorV1,
  SpotlightSkill,
} from "@inupedia/spotlight-protocol";

const dynamicTools = new Map<string, ClientTool<any, any>>();
const dynamicSkills = new Map<string, SpotlightSkill>();
const contextSlices = new Map<string, () => unknown>();
const toolMutationListeners = new Set<() => void>();

function notifyToolsChanged(): void {
  for (const listener of toolMutationListeners) {
    listener();
  }
}

export function onDynamicToolsChanged(listener: () => void): () => void {
  toolMutationListeners.add(listener);
  return () => {
    toolMutationListeners.delete(listener);
  };
}

export function registerDynamicTools(
  tools: readonly ClientTool<any, any>[],
): () => void {
  const registeredNames: string[] = [];
  for (const tool of tools) {
    const desc = getClientToolDescriptor(tool);
    dynamicTools.set(desc.name, tool);
    registeredNames.push(desc.name);
  }
  if (registeredNames.length > 0) {
    notifyToolsChanged();
  }
  return () => {
    let changed = false;
    for (let i = 0; i < registeredNames.length; i += 1) {
      const name = registeredNames[i]!;
      if (dynamicTools.get(name) === tools[i]) {
        dynamicTools.delete(name);
        changed = true;
      }
    }
    if (changed) notifyToolsChanged();
  };
}

export function registerDynamicSkill(skill: SpotlightSkill): () => void {
  dynamicSkills.set(skill.name, skill);
  return () => {
    if (dynamicSkills.get(skill.name) === skill) {
      dynamicSkills.delete(skill.name);
    }
  };
}

export function getDynamicTools(): ClientTool<any, any>[] {
  return [...dynamicTools.values()];
}

export function getDynamicSkills(): SpotlightSkill[] {
  return [...dynamicSkills.values()];
}

export function registerDynamicContextSlice(
  key: string,
  getter: () => unknown,
): () => void {
  const trimmed = key.trim();
  if (!trimmed) return () => {};
  contextSlices.set(trimmed, getter);
  return () => {
    if (contextSlices.get(trimmed) === getter) {
      contextSlices.delete(trimmed);
    }
  };
}

export function composeEffectiveUiContext(
  baseGetter?: () => AgentUiContext | undefined,
): AgentUiContext {
  const base = baseGetter?.() ?? {};
  const merged: Record<string, unknown> =
    base && typeof base === "object" ? { ...(base as Record<string, unknown>) } : {};
  for (const [key, getter] of contextSlices.entries()) {
    try {
      const value = getter();
      if (value !== undefined) {
        merged[key] = value;
      }
    } catch {
      // Ignore transient errors from unmounting component getters.
    }
  }
  return merged as AgentUiContext;
}

export function collectAllActiveTools(
  configuredTools: readonly ClientTool<any, any>[],
): ClientTool<any, any>[] {
  const byName = new Map<string, ClientTool<any, any>>();
  for (const tool of getAutoDiscoveredTools()) {
    byName.set(getClientToolDescriptor(tool).name, tool);
  }
  for (const tool of configuredTools) {
    byName.set(getClientToolDescriptor(tool).name, tool);
  }
  for (const tool of dynamicTools.values()) {
    byName.set(getClientToolDescriptor(tool).name, tool);
  }
  return [...byName.values()];
}

export function collectActiveToolDescriptors(
  configuredTools: readonly ClientTool<any, any>[],
  uiContext: Record<string, unknown> = {},
): FrontendToolDescriptorV1[] {
  const tools = collectAllActiveTools(configuredTools);
  const descriptors: FrontendToolDescriptorV1[] = [];
  for (const tool of tools) {
    const desc = getClientToolDescriptor(tool);
    const meta = (
      tool as unknown as {
        [key: symbol]: { when?: (ctx: Record<string, unknown>) => boolean };
      }
    )[Symbol.for("inupedia.spotlight.client-tool")];
    if (!meta?.when || meta.when(uiContext)) {
      descriptors.push(desc);
    }
  }
  return descriptors;
}

export function resetDynamicScopeForTests(): void {
  dynamicTools.clear();
  dynamicSkills.clear();
  contextSlices.clear();
}
