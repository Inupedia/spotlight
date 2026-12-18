<template>
  <component
    :is="customPreviewComponent"
    v-if="customPreviewComponent"
    :id="editorId"
    :model-value="displayValue"
    :theme="theme"
    preview-theme="github"
    code-theme="github"
    class="thinking-bar-md-preview"
  />
  <div
    v-else
    :id="editorId"
    class="thinking-bar-md-preview spotlight-lite-md"
    :class="theme === 'dark' ? 'is-dark' : 'is-light'"
    v-html="renderedHtml"
  />
</template>

<script setup lang="ts">
import { computed, ref, watch, type Component } from "vue";
import {
  formatSpotlightKnowledgeMarkdown,
  getCustomSpotlightMarkdownComponent,
  preprocessKnowledgeMarkdown,
  renderSpotlightMarkdownHtml,
} from "../store/pipeline/spotlightMarkdown.js";

const props = withDefaults(
  defineProps<{
    modelValue: string;
    formatKnowledge?: boolean;
    editorId?: string;
    theme?: "light" | "dark";
  }>(),
  {
    formatKnowledge: false,
    editorId: "spotlight-knowledge-preview",
    theme: "light",
  },
);

const customPreviewComponent = computed(
  () => getCustomSpotlightMarkdownComponent() as Component | null,
);

const formattedValue = ref("");
let formatGeneration = 0;

const displayValue = computed(() => {
  if (!props.formatKnowledge) return props.modelValue;
  return formattedValue.value || preprocessKnowledgeMarkdown(props.modelValue);
});

const renderedHtml = computed(() =>
  renderSpotlightMarkdownHtml(displayValue.value),
);

watch(
  () => [props.modelValue, props.formatKnowledge] as const,
  async ([value, shouldFormat]) => {
    if (!shouldFormat) {
      formattedValue.value = "";
      return;
    }
    const generation = ++formatGeneration;
    const next = await formatSpotlightKnowledgeMarkdown(value);
    if (generation === formatGeneration) {
      formattedValue.value = next;
    }
  },
  { immediate: true },
);
</script>

<style scoped>
.spotlight-lite-md {
  font-size: 13.5px;
  line-height: 1.62;
  word-break: break-word;
}
.spotlight-lite-md :deep(p) {
  margin: 0 0 0.55em;
}
.spotlight-lite-md :deep(p:last-child) {
  margin-bottom: 0;
}
.spotlight-lite-md :deep(h1),
.spotlight-lite-md :deep(h2),
.spotlight-lite-md :deep(h3),
.spotlight-lite-md :deep(h4) {
  margin: 0.65em 0 0.35em;
  font-weight: 600;
  line-height: 1.35;
}
.spotlight-lite-md :deep(ul),
.spotlight-lite-md :deep(ol) {
  margin: 0.35em 0 0.6em;
  padding-left: 1.35em;
}
.spotlight-lite-md :deep(li) {
  margin: 0.18em 0;
}
.spotlight-lite-md :deep(code) {
  padding: 0.12em 0.36em;
  border-radius: 4px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.9em;
  background: rgba(148, 163, 184, 0.16);
}
.spotlight-lite-md :deep(pre) {
  margin: 0.5em 0;
  padding: 0.65em 0.8em;
  border-radius: 6px;
  overflow-x: auto;
  background: rgba(15, 23, 42, 0.08);
}
.spotlight-lite-md.is-dark :deep(pre) {
  background: rgba(15, 23, 42, 0.55);
}
.spotlight-lite-md :deep(pre code) {
  padding: 0;
  background: transparent;
}
.spotlight-lite-md :deep(.spotlight-md-table-wrap) {
  margin: 0.5em 0;
  overflow-x: auto;
}
.spotlight-lite-md :deep(table) {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}
.spotlight-lite-md :deep(th),
.spotlight-lite-md :deep(td) {
  padding: 6px 9px;
  border: 1px solid rgba(148, 163, 184, 0.28);
  text-align: left;
}
.spotlight-lite-md :deep(th) {
  font-weight: 600;
  background: rgba(148, 163, 184, 0.12);
}
.spotlight-lite-md :deep(blockquote) {
  margin: 0.45em 0;
  padding-left: 0.75em;
  border-left: 3px solid rgba(56, 189, 248, 0.55);
  opacity: 0.9;
}
</style>
