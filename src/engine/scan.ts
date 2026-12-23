import path from "node:path";
import { lintProject, scoreCompatibility } from "../lint.js";
import { parseClaudeProject } from "../parsers/claude.js";
import type { ScanResult, Scope } from "../types.js";

export async function scanProject(
  targetPath: string,
  scope: Scope,
  homeDir?: string,
): Promise<ScanResult> {
  const root = path.resolve(targetPath);
  const ir = await parseClaudeProject({ root, scope, ...(homeDir ? { homeDir } : {}) });
  const findings = await lintProject(ir);
  return {
    root,
    scope,
    ir,
    findings,
    score: scoreCompatibility(ir, findings),
  };
}
