import path from "node:path";
import { lintProject, scoreCompatibility } from "../lint.js";
import { parseProject } from "../parsers/index.js";
import type { FromSelection, ScanResult, Scope } from "../types.js";
import { parseFrom } from "./options.js";

export async function scanProject(
  targetPath: string,
  scope: Scope,
  homeDir?: string,
  from?: string | FromSelection,
): Promise<ScanResult> {
  const root = path.resolve(targetPath);
  const selection = typeof from === "string" || from === undefined ? parseFrom(typeof from === "string" ? from : undefined) : from;
  const parsed = await parseProject({
    root,
    scope,
    from: selection,
    ...(homeDir ? { homeDir } : {}),
  });
  const findings = await lintProject(parsed.ir);
  return {
    root,
    scope,
    ir: parsed.ir,
    findings,
    score: scoreCompatibility(parsed.ir, findings),
    sources: parsed.sources,
    from: selection.requested,
  };
}
