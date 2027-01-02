import { redactSecrets } from "./secrets.js";
import type { FileDiff } from "./engine/diff.js";
import type { LintFinding, MigrationPlan, ScanResult } from "./types.js";
import { VERSION } from "./version.js";

export function formatScan(scan: ScanResult): string {
  const lines = [
    `rigswap v${VERSION} — scanning ${scan.root} (scope: ${scan.scope})`,
    "",
    `Detected sources: ${scan.sources.join(", ") || "none"}`,
    `Found ${scan.ir.artifacts.length} artifact(s), ${scan.findings.length} lint finding(s).`,
    `Compatibility score: ${scan.score}/100`,
    "",
  ];
  for (const artifact of scan.ir.artifacts) {
    lines.push(`  ${artifact.path}  (${artifact.summary})`);
  }
  if (scan.findings.length > 0) {
    lines.push("", "Lint:");
    for (const finding of scan.findings) {
      lines.push(formatFinding(finding));
    }
  }
  return `${lines.join("\n")}\n`;
}

export function formatPlan(plan: MigrationPlan): string {
  const lines = [
    `rigswap v${VERSION} — plan for ${plan.root}`,
    `preset: ${plan.preset}  backend: ${plan.backend}  targets: ${plan.targets.join(", ")}`,
    `sources: ${(plan.sources ?? []).join(", ") || "claude"}`,
    `opencode: ${plan.opencodeVersion}`,
    `Compatibility score: ${plan.score}/100`,
    "",
  ];
  if (plan.opencodeVersionNote) {
    lines.push(plan.opencodeVersionNote, "");
  }
  if (plan.skippedSourceFiles && plan.skippedSourceFiles.length > 0) {
    lines.push(
      `Skipped source files (left untouched): ${plan.skippedSourceFiles.join(", ")}`,
      "",
    );
  }
  for (const item of plan.items) {
    lines.push(`  [${item.fidelity.toUpperCase()}] ${item.source} -> ${item.destination}`);
    lines.push(`           ${item.notes}`);
  }
  if (plan.findings.length > 0) {
    lines.push("", "Warnings:");
    for (const finding of plan.findings) {
      lines.push(formatFinding(finding));
    }
  }
  lines.push("", "Files:");
  for (const file of plan.files) {
    lines.push(`  ${file.path}`);
  }
  return `${lines.join("\n")}\n`;
}

export function formatDiffs(diffs: FileDiff[]): string {
  const changing = diffs.filter((diff) => diff.status !== "unchanged");
  if (changing.length === 0) {
    return "No planned file changes.\n";
  }
  return `${changing.map((diff) => diff.patch.trimEnd()).join("\n\n")}\n`;
}

export function formatFindings(findings: LintFinding[]): string {
  if (findings.length === 0) {
    return "No findings.\n";
  }
  return `${findings.map(formatFinding).join("\n")}\n`;
}

function formatFinding(finding: LintFinding): string {
  const hint = finding.hint ? ` — ${finding.hint}` : "";
  const location = finding.line ? `${finding.path}:${finding.line}` : finding.path;
  const message = redactSecrets(finding.message);
  if (!message.includes("\n")) {
    return `  [${finding.severity}] ${location}: ${message}${hint}`;
  }
  const [first, ...rest] = message.split("\n");
  return [`  [${finding.severity}] ${location}: ${first}${hint}`, ...rest.map((line) => `           ${line}`)].join("\n");
}

export function jsonDump(value: unknown): string {
  return `${JSON.stringify(value, jsonReplacer, 2)}\n`;
}

function jsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === "string") {
    return redactSecrets(value);
  }
  return value;
}
