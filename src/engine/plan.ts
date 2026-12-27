import { emitAgentsMd } from "../emitters/agents-md.js";
import { emitAider } from "../emitters/aider.js";
import { emitCodex } from "../emitters/codex.js";
import { emitCursor } from "../emitters/cursor.js";
import { emitLiteLLM } from "../emitters/litellm.js";
import { emitOpenCode } from "../emitters/opencode.js";
import { emitWindsurf } from "../emitters/windsurf.js";
import { resolveBackend } from "../mappers.js";
import { detectOpenCodeVersion } from "../opencode-version.js";
import type {
  BackendId,
  MigrationPlan,
  OpenCodeVersionRequest,
  PresetId,
  ScanResult,
  TargetId,
} from "../types.js";
import { resolveTargets } from "./options.js";

export async function planMigration(
  scan: ScanResult,
  options: {
    preset: PresetId;
    backend: BackendId;
    target?: string;
    endpoint?: string;
    opencodeVersion?: OpenCodeVersionRequest;
    pathEnv?: string;
  },
): Promise<MigrationPlan> {
  const targets = resolveTargets(options.preset, options.target);
  const backend = resolveBackend(options.backend, options.endpoint);
  const detection = await detectOpenCodeVersion({
    requested: options.opencodeVersion ?? "auto",
    ...(options.pathEnv ? { pathEnv: options.pathEnv } : {}),
  });
  const files = [];
  const items = [];

  if (
    targets.includes("agents-md") ||
    targets.includes("opencode") ||
    targets.includes("codex") ||
    targets.includes("cursor") ||
    targets.includes("aider") ||
    targets.includes("windsurf")
  ) {
    const emitted = emitAgentsMd(scan.ir);
    files.push(...emitted.files);
    items.push(...emitted.items);
  }
  if (targets.includes("opencode")) {
    const emitted = await emitOpenCode(scan.ir, backend, detection.version);
    files.push(...emitted.files);
    items.push(...emitted.items);
  }
  if (targets.includes("codex")) {
    const emitted = emitCodex(scan.ir, backend);
    files.push(...emitted.files);
    items.push(...emitted.items);
  }
  if (targets.includes("litellm")) {
    const emitted = emitLiteLLM(scan.ir, backend);
    files.push(...emitted.files);
    items.push(...emitted.items);
  }
  if (targets.includes("cursor")) {
    const emitted = emitCursor(scan.ir);
    files.push(...emitted.files);
    items.push(...emitted.items);
  }
  if (targets.includes("aider")) {
    const emitted = emitAider(scan.ir, backend);
    files.push(...emitted.files);
    items.push(...emitted.items);
  }
  if (targets.includes("windsurf")) {
    const emitted = emitWindsurf(scan.ir);
    files.push(...emitted.files);
    items.push(...emitted.items);
  }

  return {
    root: scan.root,
    preset: options.preset,
    backend: options.backend,
    targets,
    items,
    files: dedupeFiles(files),
    findings: scan.findings,
    score: scan.score,
    opencodeVersion: detection.version,
    ...(detection.note ? { opencodeVersionNote: detection.note } : {}),
  };
}

function dedupeFiles<T extends { path: string }>(files: T[]): T[] {
  const seen = new Map<string, T>();
  for (const file of files) {
    seen.set(file.path, file);
  }
  return [...seen.values()];
}

export function wantsTarget(targets: TargetId[], target: TargetId): boolean {
  return targets.includes(target);
}
