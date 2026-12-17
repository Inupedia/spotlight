import type { SpotlightSkill } from "@inupedia/spotlight-protocol";
import {
  loadBundledSkillsFromGlob,
  parseSpotlightSkillMarkdown,
} from "@inupedia/spotlight-client";
import { getSpotlightConfig } from "../plugin.js";

/** Host-provided skill pool for each create-run request. */
export function getSkillsPoolForRun(): SpotlightSkill[] {
  const config = getSpotlightConfig();
  if (config.getSkillsForRun) {
    return config.getSkillsForRun();
  }
  const skills = config.skills;
  return typeof skills === "function" ? skills() : (skills ?? []);
}

export { getBypassMatchedSkills, getModelInvokableSkills } from "./matching.js";
export { formatSkillsWithinBudget } from "./skillListing.js";
export { loadBundledSkillsFromGlob, parseSpotlightSkillMarkdown };
