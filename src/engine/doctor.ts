import { constants } from "node:fs";
import { access } from "node:fs/promises";
import path from "node:path";
import { BACKEND_PRESETS } from "../mappers.js";
import { readTextIfExists, writeText } from "../fsutil.js";
import {
  collectManifestEnvNames,
  MANIFEST_FILENAME,
  parseManifest,
  stringifyManifest,
} from "../harness/manifest.js";
import { probeModels, recommendRoles, type ProbeResult, type RoleRecommendations } from "../probe.js";
import type { BackendId } from "../types.js";
import { parseBackend } from "./options.js";

const CLI_NAMES = ["opencode", "aider", "codex", "goose", "litellm", "ollama", "llama-swap"] as const;

export interface DoctorCliStatus {
  name: string;
  available: boolean;
  path?: string;
}

export interface DoctorEnvStatus {
  name: string;
  set: boolean;
}

export interface DoctorResult {
  clis: DoctorCliStatus[];
  env: DoctorEnvStatus[];
  live?: ProbeResult;
  recommendations?: RoleRecommendations;
  applied?: string[];
}

export async function runDoctor(
  targetPath: string,
  options: {
    live?: boolean;
    backend?: string;
    endpoint?: string;
    timeoutMs?: number;
    apply?: boolean;
    pathEnv?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<DoctorResult> {
  const root = path.resolve(targetPath);
  const pathEnv = options.pathEnv ?? process.env.PATH ?? "";
  const env = options.env ?? process.env;
  const clis: DoctorCliStatus[] = [];
  for (const name of CLI_NAMES) {
    const found = await findOnPath(name, pathEnv);
    clis.push(found ? { name, available: true, path: found } : { name, available: false });
  }

  const manifestText = await readTextIfExists(path.join(root, MANIFEST_FILENAME));
  const manifest = manifestText ? parseManifest(manifestText) : undefined;
  const envNames = new Set<string>(manifest ? collectManifestEnvNames(manifest) : []);
  const backendId = parseBackend(options.backend ?? manifest?.backend.id ?? "llama-swap");
  envNames.add(BACKEND_PRESETS[backendId].apiKeyEnv);
  const envStatus = [...envNames].sort().map((name) => ({
    name,
    set: Boolean(env[name]),
  }));

  const result: DoctorResult = { clis, env: envStatus };
  if (!options.live) {
    return result;
  }

  const endpoint = (options.endpoint ?? manifest?.backend.endpoint ?? BACKEND_PRESETS[backendId].apiBase).replace(
    /\/$/,
    "",
  );
  const live = await probeModels({
    endpoint,
    backend: backendId,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  result.live = live;
  if (live.ok) {
    result.recommendations = recommendRoles(live.models);
  }
  if (options.apply && result.recommendations) {
    result.applied = await applyRecommendations(root, backendId, result.recommendations, manifestText);
  }
  return result;
}

export function formatDoctor(result: DoctorResult): string {
  const lines = ["rigswap doctor", "", "CLIs:"];
  for (const cli of result.clis) {
    lines.push(`  ${cli.available ? "found" : "missing"}  ${cli.name}`);
  }
  lines.push("", "Environment variables (names only):");
  if (result.env.length === 0) {
    lines.push("  none referenced");
  }
  for (const item of result.env) {
    lines.push(`  ${item.set ? "set" : "missing"}  ${item.name}`);
  }
  if (result.live) {
    lines.push("", "Live probe:");
    if (result.live.ok) {
      lines.push(`  reached ${result.live.endpoint} via ${result.live.source}`);
      for (const model of result.live.models) {
        lines.push(`    ${model}`);
      }
      if (result.recommendations) {
        lines.push("  recommended roles:");
        lines.push(`    local-reasoning: ${result.recommendations["local-reasoning"]}`);
        lines.push(`    local-coder: ${result.recommendations["local-coder"]}`);
        lines.push(`    local-fast: ${result.recommendations["local-fast"]}`);
      }
    } else {
      lines.push(`  offline: ${result.live.error ?? "unreachable"}`);
      if (result.live.hint) {
        lines.push(`  ${result.live.hint}`);
      }
    }
  }
  if (result.applied && result.applied.length > 0) {
    lines.push("", `Updated: ${result.applied.join(", ")}`);
  }
  return `${lines.join("\n")}\n`;
}

async function applyRecommendations(
  root: string,
  backendId: BackendId,
  recommendations: RoleRecommendations,
  manifestText: string | undefined,
): Promise<string[]> {
  const updated: string[] = [];
  if (manifestText) {
    const manifest = parseManifest(manifestText);
    manifest.models = { ...recommendations };
    await writeText(path.join(root, MANIFEST_FILENAME), stringifyManifest(manifest));
    updated.push(MANIFEST_FILENAME);
  }
  const litellmPath = path.join(root, "litellm-config.yaml");
  const litellm = await readTextIfExists(litellmPath);
  if (litellm) {
    const next = rewriteLiteLLMModels(litellm, backendId, recommendations);
    if (next !== litellm) {
      await writeText(litellmPath, next);
      updated.push("litellm-config.yaml");
    }
  }
  return updated;
}

function rewriteLiteLLMModels(
  text: string,
  backendId: BackendId,
  recommendations: RoleRecommendations,
): string {
  const prefix = BACKEND_PRESETS[backendId].litellmPrefix;
  let next = text;
  for (const tier of ["local-fast", "local-coder", "local-reasoning"] as const) {
    const pattern = new RegExp(`(model_name:\\s*${tier}[\\s\\S]*?model:\\s*)([^\\n]+)`);
    next = next.replace(pattern, `$1${prefix}/${recommendations[tier]}`);
  }
  return next;
}

async function findOnPath(binary: string, pathEnv: string): Promise<string | undefined> {
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, binary);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}
