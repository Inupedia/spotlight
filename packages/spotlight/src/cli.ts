#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  formatIntegrationCostReportMarkdown,
  generateIntegrationCostReport,
  scanProjectCapabilities,
} from "@inupedia/spotlight-client/node";

function printHelp(): void {
  console.log(`Usage: spotlight <command> [projectDir] [options]

Commands:
  scan [projectDir]    Statically scan L0 routes, L1 Element Plus UI, L2/GATED candidates, and L3 GIS/3D engines
  report [projectDir]  Generate the 11-metric Spotlight 1.0 Integration Cost & Capability Audit Report

Options:
  --json               Output structured JSON instead of Markdown / summary text
  --out <file>         Write output to file (e.g. INTEGRATION_REPORT.md)
  -h, --help           Show this help message
`);
}

function parseCliArgs(argv: string[]): {
  command: string | null;
  projectDir: string;
  json: boolean;
  outFile: string | null;
  help: boolean;
} {
  let command: string | null = null;
  let projectDir = process.cwd();
  let dirAssigned = false;
  let json = false;
  let outFile: string | null = null;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--out" || arg === "-o") {
      const next = argv[i + 1];
      if (next) {
        outFile = resolve(process.cwd(), next);
        i += 1;
      }
    } else if (!arg.startsWith("-")) {
      if (!command) {
        command = arg;
      } else if (!dirAssigned) {
        projectDir = resolve(process.cwd(), arg);
        dirAssigned = true;
      }
    }
  }

  return { command, projectDir, json, outFile, help };
}

function formatScanSummary(
  scan: ReturnType<typeof scanProjectCapabilities>,
): string {
  const l2Candidates = scan.candidates.filter((c) => c.classification === "L2");
  const gatedCandidates = scan.candidates.filter(
    (c) => c.classification === "GATED",
  );
  const lines = [
    `Spotlight 1.0 Static Capability Scan — ${scan.projectRoot}`,
    `  Scanned source files : ${scan.scannedFilesCount}`,
    `  L0 Routes            : ${scan.routes.length}`,
    `  L1 Element Plus views: ${scan.l1UiSurfaces.length} (elementPlusAdapter: ${scan.usesElementPlusAdapter ? "enabled" : "off"})`,
    `  L2 Read/UI candidates: ${l2Candidates.length} (${l2Candidates.filter((c) => c.alreadyBound).length} already bound)`,
    `  GATED Write/Danger   : ${gatedCandidates.length} functions + ${scan.l1UiSurfaces.reduce((s, v) => s + v.gatedButtons.length, 0)} danger/submit buttons (default-denied)`,
    `  L3 Heavy GIS/3D files: ${scan.l3Modules.length} (useSpotlightReady barriers: ${scan.readyBarriersCount})`,
    `  Bound Spotlight tools: ${scan.boundTools.length}`,
  ];
  return lines.join("\n");
}

export function runSpotlightCli(argv = process.argv.slice(2)): number {
  const parsed = parseCliArgs(argv);
  if (parsed.help || !parsed.command) {
    printHelp();
    return parsed.help ? 0 : 1;
  }

  if (parsed.command === "scan") {
    const scan = scanProjectCapabilities({ projectRoot: parsed.projectDir });
    const output = parsed.json
      ? `${JSON.stringify(scan, null, 2)}\n`
      : `${formatScanSummary(scan)}\n`;
    if (parsed.outFile) {
      writeFileSync(parsed.outFile, output, "utf8");
      console.log(`Wrote scan output to ${parsed.outFile}`);
    } else {
      process.stdout.write(output);
    }
    return 0;
  }

  if (parsed.command === "report") {
    const report = generateIntegrationCostReport({
      projectRoot: parsed.projectDir,
    });
    const output = parsed.json
      ? `${JSON.stringify(report, null, 2)}\n`
      : `${formatIntegrationCostReportMarkdown(report)}\n`;
    if (parsed.outFile) {
      writeFileSync(parsed.outFile, output, "utf8");
      console.log(`Wrote integration cost report to ${parsed.outFile}`);
    } else {
      process.stdout.write(output);
    }
    return 0;
  }

  console.error(`Unknown spotlight command: ${parsed.command}`);
  printHelp();
  return 1;
}

if (
  typeof process !== "undefined" &&
  process.argv[1] &&
  /spotlight|cli\.[cm]?[jt]s$/i.test(process.argv[1])
) {
  const code = runSpotlightCli();
  if (code !== 0) process.exitCode = code;
}
