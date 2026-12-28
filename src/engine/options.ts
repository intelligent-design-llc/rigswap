import type {
  BackendId,
  CliOptions,
  FromSelection,
  OpenCodeVersionRequest,
  PresetId,
  Scope,
  SourceId,
  TargetId,
} from "../types.js";
import { parseOpenCodeVersion } from "../opencode-version.js";

const PRESETS: Record<PresetId, TargetId[]> = {
  "opencode-litellm": ["agents-md", "opencode", "litellm"],
  "codex-local": ["agents-md", "codex", "litellm"],
  "portable-all": ["agents-md", "opencode", "codex", "litellm"],
  "open-source": ["agents-md", "opencode", "litellm", "aider"],
  "open-source-all": ["agents-md", "opencode", "litellm", "aider", "cline", "continue", "goose"],
  cursor: ["agents-md", "cursor"],
  aider: ["agents-md", "aider"],
  windsurf: ["agents-md", "windsurf"],
  cline: ["agents-md", "cline"],
  continue: ["agents-md", "continue"],
  goose: ["agents-md", "goose"],
};

const TARGETS: TargetId[] = [
  "agents-md",
  "opencode",
  "codex",
  "litellm",
  "cursor",
  "aider",
  "windsurf",
  "cline",
  "continue",
  "goose",
  "zed",
  "amp",
];

const SOURCES: SourceId[] = ["claude", "codex", "cursor", "windsurf", "copilot", "cline", "continue", "goose"];

export const ALL_TARGETS = TARGETS;
export const ALL_SOURCES = SOURCES;
export const PRESET_TARGETS = PRESETS;

export function parseScope(value: string | undefined): Scope {
  if (!value || value === "project") return "repo";
  if (value === "repo" || value === "global" || value === "all") {
    return value;
  }
  if (value === "user") {
    return "global";
  }
  throw new Error(`Invalid --scope ${value}. Use repo, project, global, user, or all.`);
}

export function parsePreset(value: string | undefined): PresetId {
  if (!value) return "portable-all";
  if (
    value === "opencode-litellm" ||
    value === "codex-local" ||
    value === "portable-all" ||
    value === "open-source" ||
    value === "open-source-all" ||
    value === "cursor" ||
    value === "aider" ||
    value === "windsurf" ||
    value === "cline" ||
    value === "continue" ||
    value === "goose"
  ) {
    return value;
  }
  throw new Error(
    `Invalid --preset ${value}. Use opencode-litellm, codex-local, portable-all, open-source, open-source-all, cursor, aider, windsurf, cline, continue, or goose.`,
  );
}

export function parseFrom(value: string | undefined): FromSelection {
  if (!value || value === "auto") {
    return { requested: "auto", sources: "auto" };
  }
  if (value === "all") {
    return { requested: "all", sources: [...SOURCES] };
  }
  const parsed = value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parsed.length === 0) {
    throw new Error(
      "Invalid --from. Use auto, all, claude, codex, cursor, windsurf, copilot, cline, continue, goose, or a CSV of those sources.",
    );
  }
  const sources: SourceId[] = [];
  for (const source of parsed) {
    if (source === "auto" || source === "all") {
      throw new Error("Invalid --from. `auto` and `all` cannot be combined with other sources.");
    }
    if (!SOURCES.includes(source as SourceId)) {
      throw new Error(
        `Invalid --from ${source}. Use auto, all, claude, codex, cursor, windsurf, copilot, cline, continue, goose, or a CSV of those sources.`,
      );
    }
    if (!sources.includes(source as SourceId)) {
      sources.push(source as SourceId);
    }
  }
  return { requested: value, sources };
}

export function parseBackend(value: string | undefined): BackendId {
  if (!value) return "llama-swap";
  if (
    value === "llama-swap" ||
    value === "ollama" ||
    value === "vllm" ||
    value === "litellm" ||
    value === "openrouter" ||
    value === "venice" ||
    value === "custom"
  ) {
    return value;
  }
  throw new Error(
    `Invalid --backend ${value}. Use llama-swap, ollama, vllm, litellm, openrouter, venice, or custom.`,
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
        `Invalid --target ${target}. Use agents-md, opencode, codex, litellm, cursor, aider, windsurf, cline, continue, goose, zed, amp.`,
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
    from: "auto",
  };
}
