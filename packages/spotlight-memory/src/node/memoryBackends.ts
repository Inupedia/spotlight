export type SemanticMemoryBackend = "sqlite";
export type ExactMemoryBackend = "file";

export function resolveSemanticMemoryBackend(): SemanticMemoryBackend {
  return "sqlite";
}

export function resolveExactMemoryBackend(): ExactMemoryBackend {
  return "file";
}

export function resolveEffectiveSemanticMemoryBackend(): SemanticMemoryBackend {
  return "sqlite";
}

export function isRemoteMemoryBackend(_params: {
  exact: ExactMemoryBackend;
  semantic: SemanticMemoryBackend;
}): boolean {
  return false;
}
