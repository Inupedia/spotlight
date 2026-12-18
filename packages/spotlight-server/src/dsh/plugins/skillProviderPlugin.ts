import type { Context } from "@deepseek-ai/cordis";
import { isSkillName } from "@deepseek-ai/dsh-skill";
import type { SpotlightSkill } from "@inupedia/spotlight-protocol";

export interface NormalizedSpotlightSkill {
  dshName: string;
  originalName: string;
  displayName: string;
  description: string;
  whenToUse?: string;
  content: string;
  allowedTools: string[];
  modelInvocable: boolean;
  userInvocable: boolean;
}

/**
 * Convert legacy dotted or mixed-case skill identifiers (e.g. `skill.layer.control`,
 * `skill.tunnel.erlangshan2`) into valid DSH kebab-case skill names
 * (`/^[a-z0-9]+(?:-[a-z0-9]+)*$/`).
 */
export function toDshSkillName(rawName: string, fallbackIndex = 0): string {
  const stripped = rawName.trim().replace(/^skill[._-]+/iu, "");
  const candidate = (stripped || rawName)
    .toLocaleLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .replace(/-{2,}/gu, "-");
  if (candidate && isSkillName(candidate)) return candidate;
  return `spotlight-skill-${fallbackIndex + 1}`;
}

function extractAllowedTools(skill: SpotlightSkill): string[] {
  if (Array.isArray(skill.allowedTools) && skill.allowedTools.length > 0) {
    return [...skill.allowedTools];
  }
  const deps = (
    skill as SpotlightSkill & {
      dependencies?: {
        tools?: Array<string | { value?: string }>;
      };
    }
  ).dependencies?.tools;
  if (!Array.isArray(deps)) return [];
  return deps
    .map((entry) => (typeof entry === "string" ? entry : entry?.value ?? ""))
    .filter(Boolean);
}

function buildSkillMarkdownBody(skill: SpotlightSkill, allowedTools: string[]): string {
  const parts: string[] = [];
  if (skill.displayName) {
    parts.push(`# ${skill.displayName}`);
  }
  if (skill.whenToUse?.trim()) {
    parts.push(`适用场景：${skill.whenToUse.trim()}`);
  }
  if (allowedTools.length > 0) {
    parts.push(`关联工具：${allowedTools.map((t) => `\`${t}\``).join("、")}`);
  }
  if (skill.skillInstructionBody?.trim()) {
    parts.push(skill.skillInstructionBody.trim());
  } else if (skill.description?.trim()) {
    parts.push(skill.description.trim());
  }
  return parts.join("\n\n").trim();
}

/**
 * Scoped Skill Provider controller mounted on an individual `agent.ctx`.
 * Keeps consumer Skills dynamic per browser session/project and maps between
 * DSH kebab-case skill names and Spotlight's original skill metadata.
 */
export class SpotlightSkillScopeController {
  private readonly disposers = new Map<string, () => void>();
  private readonly skillsByDshName = new Map<string, NormalizedSpotlightSkill>();
  private readonly skillsByToolName = new Map<string, NormalizedSpotlightSkill[]>();
  private lastDigest = "";

  constructor(private readonly agentCtx: Context) {}

  syncSkills(skills: readonly SpotlightSkill[] = []): void {
    const digest = JSON.stringify(
      skills.map((s) => [
        s.name,
        s.description,
        s.whenToUse,
        s.skillInstructionBody,
        extractAllowedTools(s),
      ]),
    );
    if (digest === this.lastDigest) return;
    this.lastDigest = digest;

    for (const dispose of this.disposers.values()) dispose();
    this.disposers.clear();
    this.skillsByDshName.clear();
    this.skillsByToolName.clear();

    const usedNames = new Set<string>();
    skills.forEach((skill, idx) => {
      let dshName = toDshSkillName(skill.name, idx);
      while (usedNames.has(dshName)) {
        dshName = `${dshName}-${idx + 1}`;
      }
      usedNames.add(dshName);

      const allowedTools = extractAllowedTools(skill);
      const content = buildSkillMarkdownBody(skill, allowedTools);
      const allowImplicit = skill.policy?.allowImplicitInvocation !== false;
      const normalized: NormalizedSpotlightSkill = {
        dshName,
        originalName: skill.name,
        displayName: skill.displayName || skill.name,
        description: skill.description || skill.displayName || skill.name,
        whenToUse: skill.whenToUse,
        content,
        allowedTools,
        modelInvocable: allowImplicit,
        userInvocable: true,
      };

      const dispose = this.agentCtx.skills.register({
        name: dshName,
        description: normalized.whenToUse
          ? `${normalized.description}（${normalized.whenToUse}）`
          : normalized.description,
        whenToUse: normalized.whenToUse,
        content: normalized.content,
        source: "project-dsh",
        invocation: {
          modelInvocable: normalized.modelInvocable,
          userInvocable: normalized.userInvocable,
        },
      });
      this.disposers.set(dshName, dispose);
      this.skillsByDshName.set(dshName, normalized);

      for (const toolName of allowedTools) {
        const bucket = this.skillsByToolName.get(toolName) ?? [];
        bucket.push(normalized);
        this.skillsByToolName.set(toolName, bucket);
      }
    });
  }

  resolveByDshOrOriginalName(name: string): NormalizedSpotlightSkill | undefined {
    const direct = this.skillsByDshName.get(name);
    if (direct) return direct;
    for (const entry of this.skillsByDshName.values()) {
      if (entry.originalName === name) return entry;
    }
    return undefined;
  }

  resolveForTool(toolName: string): NormalizedSpotlightSkill | undefined {
    return this.skillsByToolName.get(toolName)?.[0];
  }

  dispose(): void {
    for (const dispose of this.disposers.values()) dispose();
    this.disposers.clear();
    this.skillsByDshName.clear();
    this.skillsByToolName.clear();
  }
}
