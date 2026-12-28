import { stringify as stringifyYaml } from "yaml";
import { loadHarness } from "../harness/load.js";
import type { HarnessManifest } from "../harness/manifest.js";
import type { LintFinding } from "../types.js";
import type { Workspace } from "./workspace.js";

export interface InspectResult {
  manifestPath: string;
  local: HarnessManifest;
  resolved: HarnessManifest;
  findings: LintFinding[];
}

export async function inspectHarness(
  workspace: Workspace,
  options: { offline?: boolean } = {},
): Promise<InspectResult> {
  const loaded = await loadHarness(workspace.manifestPath, {
    root: workspace.root,
    ...(options.offline ? { offline: true } : {}),
  });
  return {
    manifestPath: workspace.manifestPath,
    local: loaded.local,
    resolved: loaded.resolved,
    findings: loaded.findings,
  };
}

export function formatInspect(result: InspectResult): string {
  const lines = [`Resolved harness from ${result.manifestPath}`, ""];
  if (result.local.extends) {
    lines.push(`extends: ${formatExtends(result.local.extends)}`, "");
  }
  lines.push(stringifyYaml(result.resolved).trimEnd(), "");
  if (result.findings.length > 0) {
    lines.push("Findings:");
    for (const finding of result.findings) {
      lines.push(`  [${finding.severity}] ${finding.path}: ${finding.message}`);
    }
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

function formatExtends(value: NonNullable<InspectResult["local"]["extends"]>): string {
  const items = Array.isArray(value) ? value : [value];
  return items
    .map((item) => (typeof item === "string" ? item : item.sha256 ? `${item.source} (sha256=${item.sha256})` : item.source))
    .join(", ");
}
