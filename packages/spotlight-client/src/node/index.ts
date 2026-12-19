export {
  joinSkillScriptPath,
  type SkillScriptRunResult,
} from "../skillScriptPath.js";
export { createNodeSkillScriptRunner } from "./skillScriptRunner.js";
export {
  DEFAULT_SKILL_ROOTS,
  scanProjectSkills,
  type ScanProjectSkillsOptions,
  type ScannedSkill,
  type SkillRootInput,
  type SkillScanDiagnostic,
  type SkillScanMode,
  type SkillScanResult,
} from "./capabilities/skillScanner.js";
export {
  validateAgentSkillMarkdown,
  type AgentSkillDiagnostic,
  type AgentSkillDiagnosticCode,
  type AgentSkillDiagnosticSeverity,
  type AgentSkillValidationResult,
  type ValidatedAgentSkill,
  type ValidateAgentSkillMarkdownInput,
} from "./capabilities/skillValidator.js";
export {
  validateScannedSkill,
  type ValidateScannedSkillInput,
} from "./capabilities/skillFileValidator.js";
export {
  validateSpotlightCapabilities,
  type CapabilityDiagnostic,
  type ValidateSpotlightCapabilitiesInput,
  type ValidateSpotlightCapabilitiesResult,
} from "./capabilities/validateCapabilities.js";
export {
  runSpotlightInit,
  type DetectedFramework,
  type InitPatchPreview,
  type SpotlightInitOptions,
  type SpotlightInitResult,
} from "./cli/initProject.js";
export {
  generateReviewedSpotlightConfig,
  type ReviewGenerateOptions,
  type ReviewGenerateResult,
} from "./cli/reviewGenerate.js";
export {
  runProjectAdminCommand,
  type ProjectAdminCliOptions,
} from "./cli/projectAdminCli.js";
export {
  APP_SKILL_DEFAULT_ROOTS,
  compileProjectSkills,
  emitPrecompiledSkillsModule,
  type CompileProjectSkillsOptions,
  type CompiledProjectSkillsResult,
} from "./capabilities/skillCompiler.js";
export {
  detectSensitiveCandidate,
  scanMultiFrameworkSource,
  scanOpenApiCandidates,
  type MultiFrameworkScanResult,
  type SensitiveCheckResult,
} from "./scanner/multiFrameworkDiscovery.js";
export {
  resolveSpotlightDevAliases,
  type ResolveSpotlightDevAliasesOptions,
} from "../vite/devResolver.js";
export {
  analyzeFunctionRisk,
  discoverVirtualAutoCatalog,
  scanProjectCapabilities,
  generateProjectBindings,
  verifyProjectIntegration,
  generateIntegrationCostReport,
  formatIntegrationCostReportMarkdown,
  type CandidateRiskCategory,
  type CapabilityClassificationLevel,
  type GenerateIntegrationCostReportOptions,
  type GenerateProjectBindingsOptions,
  type GenerateProjectBindingsResult,
  type ProjectCapabilityScanResult,
  type ScanProjectCapabilitiesOptions,
  type ScannedBoundTool,
  type ScannedCandidateAction,
  type ScannedFunctionParam,
  type ScannedL1UiSurface,
  type ScannedL3EngineModule,
  type ScannedRouteCapability,
  type ScannedSpotlightFileTouch,
  type SpotlightBindingOverride,
  type SpotlightGitBaselineDiff,
  type SpotlightIntegrationCostReport,
  type VerifyProjectIntegrationOptions,
  type VerifyProjectIntegrationResult,
  type VirtualAutoCatalogEntry,
} from "./scanner/projectScanner.js";
