#!/usr/bin/env node
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatIntegrationCostReportMarkdown,
  generateIntegrationCostReport,
  generateProjectBindings,
  generateReviewedSpotlightConfig,
  runProjectAdminCommand,
  runSpotlightInit,
  scanProjectCapabilities,
  verifyProjectIntegration,
} from "@inupedia/spotlight-client/node";

function printHelp(): void {
  console.log(`Usage: spotlight <command> [projectDir] [options]

Commands:
  init [projectDir]          Detect framework/Vite/entry and preview or apply minimal 1.2 setup (--dry-run / --apply)
  scan [projectDir]          Statically scan routes, UI surfaces, Redux/Zustand/Pinia/OpenAPI candidates & diagnostics
  generate [projectDir]      Generate bindings (--review [--select a,b] updates spotlight.config.ts managed block)
  verify [projectDir]        Verify integration safety gates (--strict, --profile, --base, --zero-business-diff)
  report [projectDir]        Generate structured integration cost & capability report (--base, --json)
  project <subcommand>       Manage remote multi-project server (list | validate | preview | publish | rollback)

Options:
  --dry-run                  Preview patches without modifying files (default for \`init\`)
  --apply                    Apply unambiguous patches (idempotent on re-run)
  --entry <file>             Explicit app entry file for multi-entry / monorepo projects
  --review                   Group candidates by domain and write selected bindings to spotlight.config.ts
  --select <a,b,c>           Non-interactive candidate selection list for \`generate --review\`
  --strict                   Fail verification if git baseline or build evidence is missing
  --profile <name>           Verification profile (quick | standard | strict)
  --base <git-ref>           Compare against a Git baseline commit/branch
  --exclude <a,b,c>          Comma-separated path/symbol patterns to exclude
  --zero-business-diff       Fail \`verify\` if any business source file was modified
  --admin-url <url>          Spotlight Server admin base URL for \`spotlight project\`
  --env <environmentId>      Target environment ID for \`spotlight project\`
  --project <projectId>      Target project ID
  --base-revision <n>        Optimistic concurrency base revision for publish/rollback
  --target-revision <n>      Target historical revision for rollback
  --reason <text>            Audit reason string for publish/rollback
  --token <token>            Admin bearer token (or SPOTLIGHT_ADMIN_TOKEN env)
  --payload <file.json>      Optional JSON payload file for validate/preview
  --json                     Output structured JSON
  --out <file>               Write output to file
  -h, --help                 Show this help message
`);
}

function parseCliArgs(argv: string[]) {
  let command: string | null = null;
  let subcommand: string | null = null;
  let projectDir = process.cwd();
  let dirAssigned = false;
  let json = false;
  let dryRun = false;
  let apply = false;
  let review = false;
  let strict = false;
  let profile: string | null = null;
  let outFile: string | null = null;
  let entryFile: string | null = null;
  let gitBase: string | null = null;
  const exclude: string[] = [];
  const select: string[] = [];
  let zeroBusinessDiff = false;
  let adminUrl: string | null = null;
  let envId: string | null = null;
  let projectId: string | null = null;
  let baseRevision: number | undefined;
  let targetRevision: number | undefined;
  let reason: string | null = null;
  let token: string | null = process.env.SPOTLIGHT_ADMIN_TOKEN ?? null;
  let payloadFile: string | null = null;
  let help = false;

  const takeNext = (i: number) => argv[i + 1];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg === "-h" || arg === "--help") help = true;
    else if (arg === "--json") json = true;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--apply") apply = true;
    else if (arg === "--review") review = true;
    else if (arg === "--strict") strict = true;
    else if (arg === "--zero-business-diff") zeroBusinessDiff = true;
    else if (arg === "--profile") {
      profile = takeNext(i) ?? null;
      if (profile) i += 1;
    } else if (arg === "--entry") {
      entryFile = takeNext(i) ?? null;
      if (entryFile) i += 1;
    } else if (arg === "--base") {
      gitBase = takeNext(i) ?? null;
      if (gitBase) i += 1;
    } else if (arg === "--exclude") {
      const next = takeNext(i);
      if (next) {
        exclude.push(...next.split(",").map((s) => s.trim()).filter(Boolean));
        i += 1;
      }
    } else if (arg === "--select") {
      const next = takeNext(i);
      if (next) {
        select.push(...next.split(",").map((s) => s.trim()).filter(Boolean));
        i += 1;
      }
    } else if (arg === "--out" || arg === "-o") {
      outFile = takeNext(i) ?? null;
      if (outFile) i += 1;
    } else if (arg === "--admin-url") {
      adminUrl = takeNext(i) ?? null;
      if (adminUrl) i += 1;
    } else if (arg === "--env") {
      envId = takeNext(i) ?? null;
      if (envId) i += 1;
    } else if (arg === "--project") {
      projectId = takeNext(i) ?? null;
      if (projectId) i += 1;
    } else if (arg === "--base-revision") {
      const next = takeNext(i);
      if (next) {
        baseRevision = Number(next);
        i += 1;
      }
    } else if (arg === "--target-revision") {
      const next = takeNext(i);
      if (next) {
        targetRevision = Number(next);
        i += 1;
      }
    } else if (arg === "--reason") {
      reason = takeNext(i) ?? null;
      if (reason) i += 1;
    } else if (arg === "--token") {
      token = takeNext(i) ?? null;
      if (token) i += 1;
    } else if (arg === "--payload") {
      payloadFile = takeNext(i) ?? null;
      if (payloadFile) i += 1;
    } else if (!arg.startsWith("-")) {
      if (!command) {
        command = arg;
      } else if (command === "project" && !subcommand) {
        subcommand = arg;
      } else if (!dirAssigned) {
        projectDir = resolve(process.cwd(), arg);
        dirAssigned = true;
      }
    }
  }

  return {
    command,
    subcommand,
    projectDir,
    json,
    dryRun,
    apply,
    review,
    strict,
    profile,
    outFile,
    entryFile,
    gitBase,
    exclude,
    select,
    zeroBusinessDiff,
    adminUrl,
    envId,
    projectId,
    baseRevision,
    targetRevision,
    reason,
    token,
    payloadFile,
    help,
  };
}

function formatScanSummary(
  scan: ReturnType<typeof scanProjectCapabilities>,
): string {
  const l2Candidates = scan.candidates.filter((c) => c.classification === "L2");
  const uncertainCandidates = scan.candidates.filter(
    (c) => c.classification === "UNCERTAIN",
  );
  const gatedCandidates = scan.candidates.filter(
    (c) => c.classification === "GATED",
  );
  const lines = [
    `Spotlight 1.2 Static Capability Scan — ${scan.projectRoot}`,
    `  Scanned source files : ${scan.scannedFilesCount}`,
    `  L0 Routes            : ${scan.routes.length}`,
    `  L1 UI surfaces       : ${scan.l1UiSurfaces.length} (elementPlusAdapter: ${scan.usesElementPlusAdapter ? "enabled" : "off"})`,
    `  L2 Read/UI candidates: ${l2Candidates.length} (${l2Candidates.filter((c) => c.alreadyBound).length} already bound)`,
    `  UNCERTAIN candidates : ${uncertainCandidates.length} (held for review)`,
    `  GATED Write/Danger   : ${gatedCandidates.length} functions + ${scan.l1UiSurfaces.reduce((s, v) => s + v.gatedButtons.length, 0)} danger/submit buttons (default-denied)`,
    `  L3 Heavy GIS/3D files: ${scan.l3Modules.length} (ready barriers: ${scan.readyBarriersCount})`,
    `  Bound Spotlight tools: ${scan.boundTools.length}`,
    `  Diagnostics          : ${scan.diagnostics?.length ?? 0}`,
  ];
  return lines.join("\n");
}

export async function runSpotlightCliAsync(
  argv = process.argv.slice(2),
): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (parsed.help || !parsed.command) {
    printHelp();
    return parsed.help ? 0 : 1;
  }

  if (parsed.command === "init") {
    const result = runSpotlightInit({
      projectRoot: parsed.projectDir,
      apply: parsed.apply && !parsed.dryRun,
      projectId: parsed.projectId ?? undefined,
      entryFile: parsed.entryFile ?? undefined,
    });
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      console.log(
        `Spotlight 1.2 Init (${parsed.apply && !parsed.dryRun ? "APPLY" : "DRY-RUN"}) — projectId: ${result.projectId} [${result.framework}] (项目未远端核验)`,
      );
      for (const patch of result.patches) {
        console.log(
          `  [${patch.action.toUpperCase()}${patch.changed ? ":CHANGE" : ":NOOP"}] ${patch.file} — ${patch.reason}`,
        );
      }
      for (const diag of result.diagnostics) {
        console.log(`  [${diag.severity.toUpperCase()}:${diag.code}] ${diag.reason}`);
      }
    }
    return 0;
  }

  if (parsed.command === "project") {
    const validSubs = new Set([
      "list",
      "validate",
      "preview",
      "publish",
      "rollback",
    ]);
    if (!parsed.subcommand || !validSubs.has(parsed.subcommand)) {
      console.error(
        `Invalid spotlight project subcommand: ${parsed.subcommand ?? "(missing)"}. Expected list|validate|preview|publish|rollback.`,
      );
      return 1;
    }
    if (!parsed.adminUrl) {
      console.error("spotlight project requires --admin-url <url>.");
      return 1;
    }
    const payloadJson = parsed.payloadFile
      ? JSON.parse(readFileSync(resolve(process.cwd(), parsed.payloadFile), "utf8"))
      : undefined;
    const outcome = await runProjectAdminCommand({
      subcommand: parsed.subcommand as
        | "list"
        | "validate"
        | "preview"
        | "publish"
        | "rollback",
      adminUrl: parsed.adminUrl,
      environmentId: parsed.envId ?? undefined,
      projectId: parsed.projectId ?? undefined,
      token: parsed.token ?? undefined,
      baseRevision: parsed.baseRevision,
      targetRevision: parsed.targetRevision,
      reason: parsed.reason ?? undefined,
      payloadJson,
    });
    process.stdout.write(`${JSON.stringify(outcome, null, 2)}\n`);
    return outcome.status >= 200 && outcome.status < 300 ? 0 : 1;
  }

  return runSpotlightCli(argv);
}

export function runSpotlightCli(argv = process.argv.slice(2)): number {
  const parsed = parseCliArgs(argv);
  if (parsed.help || !parsed.command) {
    printHelp();
    return parsed.help ? 0 : 1;
  }

  if (parsed.command === "init") {
    const result = runSpotlightInit({
      projectRoot: parsed.projectDir,
      apply: parsed.apply && !parsed.dryRun,
      projectId: parsed.projectId ?? undefined,
      entryFile: parsed.entryFile ?? undefined,
    });
    process.stdout.write(
      parsed.json
        ? `${JSON.stringify(result, null, 2)}\n`
        : `Spotlight 1.2 Init — projectId=${result.projectId}, applied=${result.appliedFiles.length}\n`,
    );
    return 0;
  }

  if (parsed.command === "scan") {
    const scan = scanProjectCapabilities({ projectRoot: parsed.projectDir });
    const output = parsed.json
      ? `${JSON.stringify(scan, null, 2)}\n`
      : `${formatScanSummary(scan)}\n`;
    if (parsed.outFile) {
      const target = resolve(process.cwd(), parsed.outFile);
      writeFileSync(target, output, "utf8");
      console.log(`Wrote scan output to ${target}`);
    } else {
      process.stdout.write(output);
    }
    return 0;
  }

  if (parsed.command === "generate") {
    if (parsed.review) {
      const result = generateReviewedSpotlightConfig({
        projectRoot: parsed.projectDir,
        selectedNames: parsed.select,
        configFile: parsed.outFile ?? "spotlight.config.ts",
        dryRun: parsed.dryRun,
      });
      if (parsed.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        console.log(
          `Reviewed ${Object.keys(result.groupedCandidates).length} domain group(s); selected ${result.selectedTools.length} binding(s) -> ${result.configFile} (${result.written ? "written" : "preview"})`,
        );
      }
      return 0;
    }

    const relOut = parsed.outFile ?? "spotlight.generated.ts";
    const target = resolve(parsed.projectDir, relOut);
    const result = generateProjectBindings({
      projectRoot: parsed.projectDir,
      outFile: target,
      exclude: parsed.exclude,
    });
    writeFileSync(target, result.code, "utf8");
    if (parsed.json) {
      process.stdout.write(
        `${JSON.stringify({ outFile: target, ...result }, null, 2)}\n`,
      );
    } else {
      console.log(
        `Generated ${result.generatedTools.length} safe L2 binding(s) -> ${target} (blocked ${result.blockedGated.length} GATED mutation(s), excluded ${result.skippedExcluded.length} sensitive candidate(s))`,
      );
    }
    return 0;
  }

  if (parsed.command === "verify") {
    const verification = verifyProjectIntegration({
      projectRoot: parsed.projectDir,
      ...(parsed.gitBase ? { gitBase: parsed.gitBase } : {}),
      ...(parsed.zeroBusinessDiff ? { maxModifiedBusinessFiles: 0 } : {}),
    });
    const strictErrors: string[] = [];
    if (parsed.strict || parsed.profile === "strict") {
      if (!verification.report.gitDiff) {
        strictErrors.push(
          "STRICT_EVIDENCE_MISSING: Git baseline (`--base <ref>`) is required in strict mode (status: UNKNOWN).",
        );
      }
      if (verification.report.metrics.spotlightBundleGzipBytes === null) {
        strictErrors.push(
          "STRICT_EVIDENCE_MISSING: Production dist bundle metrics are missing (status: UNKNOWN). Run production build first.",
        );
      }
    }
    const ok = verification.ok && strictErrors.length === 0;
    const allErrors = [...verification.errors, ...strictErrors];
    if (parsed.json) {
      process.stdout.write(
        `${JSON.stringify({ ...verification, ok, errors: allErrors, strict: parsed.strict, profile: parsed.profile }, null, 2)}\n`,
      );
    } else {
      for (const warn of verification.warnings) {
        console.warn(`[WARN] ${warn}`);
      }
      if (!ok) {
        for (const err of allErrors) {
          console.error(`[FAIL] ${err}`);
        }
      } else {
        console.log(
          `[PASS] Spotlight integration verified (${verification.report.metrics.registeredToolsTotal} tool(s), ${verification.report.metrics.modifiedBusinessFilesCount} business file(s) modified).`,
        );
      }
    }
    return ok ? 0 : 1;
  }

  if (parsed.command === "report") {
    const report = generateIntegrationCostReport({
      projectRoot: parsed.projectDir,
      ...(parsed.gitBase ? { gitBase: parsed.gitBase } : {}),
    });
    const enriched = {
      ...report,
      evidenceStatus: {
        gitBaseline: report.gitDiff ? "PASS" : "UNKNOWN",
        bundleAssets:
          report.metrics.spotlightBundleGzipBytes !== null ? "PASS" : "UNKNOWN",
      },
    };
    const output = parsed.json
      ? `${JSON.stringify(enriched, null, 2)}\n`
      : `${formatIntegrationCostReportMarkdown(report)}\n`;
    if (parsed.outFile) {
      const target = resolve(process.cwd(), parsed.outFile);
      writeFileSync(target, output, "utf8");
      console.log(`Wrote integration cost report to ${target}`);
    } else {
      process.stdout.write(output);
    }
    return 0;
  }

  console.error(`Unknown spotlight command: ${parsed.command}`);
  printHelp();
  return 1;
}

const isCliMain =
  typeof process !== "undefined" &&
  Boolean(process.argv[1]) &&
  (() => {
    try {
      const invokedPath = realpathSync(resolve(process.argv[1]!));
      const modulePath = realpathSync(fileURLToPath(import.meta.url));
      return invokedPath === modulePath;
    } catch {
      try {
        return resolve(process.argv[1]!) === fileURLToPath(import.meta.url);
      } catch {
        return false;
      }
    }
  })();

if (isCliMain) {
  void runSpotlightCliAsync().then((code) => {
    if (code !== 0) process.exitCode = code;
  });
}
