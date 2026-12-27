import { readTextIfExists } from "../fsutil.js";
import { validateManifestText } from "../schema.js";
import type { LintFinding } from "../types.js";
import { resolveHarnessManifest, type ResolveExtendsOptions } from "./extends.js";
import type { HarnessManifest } from "./manifest.js";

export interface LoadedHarness {
  text: string;
  local: HarnessManifest;
  resolved: HarnessManifest;
  findings: LintFinding[];
}

export async function loadHarness(
  manifestPath: string,
  options: Omit<ResolveExtendsOptions, "manifestPath">,
): Promise<LoadedHarness> {
  const text = await readTextIfExists(manifestPath);
  if (text === undefined) {
    throw new Error(`No rigswap.yaml found at ${manifestPath}. Run \`rigswap init --yes\` first.`);
  }
  const schemaFindings = await validateManifestText(text, manifestPath);
  const resolved = await resolveHarnessManifest(text, { ...options, manifestPath });
  return {
    text,
    local: resolved.local,
    resolved: resolved.resolved,
    findings: [...schemaFindings, ...resolved.findings],
  };
}
