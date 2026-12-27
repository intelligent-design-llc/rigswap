import type { BackendId, CliOptions, OpenCodeVersionRequest, PresetId, Scope, TargetId } from "../types.js";
import { parseOpenCodeVersion } from "../opencode-version.js";

const PRESETS: Record<PresetId, TargetId[]> = {
  "opencode-litellm": ["agents-md", "opencode", "litellm"],
  "codex-local": ["agents-md", "codex", "litellm"],
  "portable-all": ["agents-md", "opencode", "codex", "litellm"],
  cursor: ["agents-md", "cursor"],
  aider: ["agents-md", "aider"],
  windsurf: ["agents-md", "windsurf"],
};

const TARGETS: TargetId[] = ["agents-md", "opencode", "codex", "litellm", "cursor", "aider", "windsurf"];

export function parseScope(value: string | undefined): Scope {
  if (!value) return "repo";
  if (value === "repo" || value === "global" || value === "all") {
    return value;
  }
  throw new Error(`Invalid --scope ${value}. Use repo, global, or all.`);
}

export function parsePreset(value: string | undefined): PresetId {
  if (!value) return "portable-all";
  if (
    value === "opencode-litellm" ||
    value === "codex-local" ||
    value === "portable-all" ||
    value === "cursor" ||
    value === "aider" ||
    value === "windsurf"
  ) {
    return value;
  }
  throw new Error(
    `Invalid --preset ${value}. Use opencode-litellm, codex-local, portable-all, cursor, aider, or windsurf.`,
  );
}

export function parseBackend(value: string | undefined): BackendId {
  if (!value) return "llama-swap";
  if (
    value === "llama-swap" ||
    value === "ollama" ||
    value === "vllm" ||
    value === "openrouter" ||
    value === "venice" ||
    value === "custom"
  ) {
    return value;
  }
  throw new Error(
    `Invalid --backend ${value}. Use llama-swap, ollama, vllm, openrouter, venice, or custom.`,
  );
}

export function parseOpenCodeVersionFlag(value: string | undefined): OpenCodeVersionRequest {
  return parseOpenCodeVersion(value);
}

export function resolveTargets(preset: PresetId, targetCsv?: string): TargetId[] {
  if (!targetCsv) {
    return PRESETS[preset];
  }
  const parsed = targetCsv
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  for (const target of parsed) {
    if (!TARGETS.includes(target as TargetId)) {
      throw new Error(
        `Invalid --target ${target}. Use agents-md, opencode, codex, litellm, cursor, aider, windsurf.`,
      );
    }
  }
  return parsed as TargetId[];
}

export function defaultOptions(): CliOptions {
  return {
    scope: "repo",
    json: false,
    backend: "llama-swap",
    preset: "portable-all",
    dryRun: false,
    yes: false,
    strict: false,
  };
}
