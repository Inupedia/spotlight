import { createVNode, render, type App } from "vue";
import {
  SPOTLIGHT_AVATAR_CONFIG_KEY,
  type SpotlightAvatarConfig,
} from "./avatar/config.js";
import type { SpotlightVuePluginOptions } from "./config.js";
import type { SpotlightVoiceConfig } from "@inupedia/spotlight-protocol";
import { SPOTLIGHT_VOICE_CONFIG_KEY } from "./avatar/voice/config.js";
import type { SpotlightScope } from "./runtime/dynamicScope.js";

const mountedShellContainers = new Set<HTMLElement>();

export async function mountSpotlightShell(
  app: App,
  options: SpotlightVuePluginOptions,
  scope?: SpotlightScope,
): Promise<void> {
  if (options.enabled === false) return;

  const avatarConfig: SpotlightAvatarConfig = {
    ...(options.avatar ?? {}),
  };
  app.provide(SPOTLIGHT_AVATAR_CONFIG_KEY, avatarConfig);
  const voiceConfig: SpotlightVoiceConfig = { ...(options.voice ?? {}) };
  app.provide(SPOTLIGHT_VOICE_CONFIG_KEY, voiceConfig);

  const { default: SpotlightShell } = await import(
    "./components/SpotlightShell.vue"
  );

  const container = document.createElement("div");
  container.id = scope
    ? `inupedia-spotlight-root-${scope.id}`
    : "inupedia-spotlight-root";
  container.dataset.spotlightRoot = scope?.id ?? "default";
  document.body.appendChild(container);
  mountedShellContainers.add(container);
  if (scope) {
    scope.runtime.shellContainer = container;
  }

  const vnode = createVNode(SpotlightShell, {
    avatarEnabled: options.avatarEnabled === true,
  });
  vnode.appContext = app._context;
  render(vnode, container);
}

export function unmountSpotlightShellForScope(scope?: SpotlightScope): void {
  const container = scope?.runtime.shellContainer as
    | HTMLElement
    | null
    | undefined;
  if (!container) return;
  render(null, container);
  container.remove();
  mountedShellContainers.delete(container);
  if (scope) {
    delete scope.runtime.shellContainer;
  }
}

export function unmountSpotlightShellForTests(): void {
  for (const container of [...mountedShellContainers]) {
    render(null, container);
    container.remove();
  }
  mountedShellContainers.clear();
}
