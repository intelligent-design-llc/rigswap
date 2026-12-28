import path from "node:path";
import { pathExists, readJsonIfExists, readTextIfExists } from "./fsutil.js";
import { MANAGED_END, MANAGED_START, STATE_DIR } from "./version.js";

export function mergeUnmanagedAgentsMd(existing: string, generated: string): string {
  const block = generated.endsWith("\n") ? generated : `${generated}\n`;
  if (!existing.trim()) {
    return block;
  }
  const generatedBody = generated.replace(MANAGED_START, "").replace(MANAGED_END, "").trim();
  const start = existing.indexOf(MANAGED_START);
  const prefix = (start === -1 ? existing : existing.slice(0, start)).trim();
  if (!prefix || generatedBody.includes(prefix) || existingContentCovered(prefix, generatedBody)) {
    return block;
  }
  return `${prefix}\n\n${block}`;
}

function existingContentCovered(existing: string, generated: string): boolean {
  return existing
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .every((line) => generated.includes(line));
}

export async function isManagedOutput(root: string, filePath: string): Promise<boolean> {
  const resolved = path.resolve(filePath);
  const relative = path.relative(path.resolve(root), resolved).split(path.sep).join("/");
  if (await listedInState(root, relative)) {
    return true;
  }
  const text = await readTextIfExists(resolved);
  return Boolean(text && (text.includes(MANAGED_START) || text.includes("rigswap:managed")));
}

export function isGeneratedHarnessOutput(root: string, filePath: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(filePath)).split(path.sep).join("/");
  if (!relative || relative.startsWith("..")) {
    return false;
  }
  if (
    relative === "AGENTS.md" ||
    relative.endsWith("/AGENTS.md") ||
    relative === ".rules" ||
    relative === "opencode.json" ||
    relative === "litellm-config.yaml" ||
    relative === "llama-swap.yaml" ||
    relative === "CONVENTIONS.md" ||
    relative === ".aider.conf.yml" ||
    relative === ".goosehints" ||
    relative === ".codex/config.toml" ||
    relative === ".zed/settings.json" ||
    relative === ".amp/settings.json" ||
    relative === ".cursor/mcp.json" ||
    relative === ".windsurf/mcp_config.json" ||
    relative === ".roo/mcp.json" ||
    relative === ".continue/config.yaml" ||
    relative === ".goose/config.yaml" ||
    relative === ".config/opencode/AGENTS.md" ||
    relative === ".config/opencode/opencode.json" ||
    relative === ".config/zed/settings.json" ||
    relative === ".config/amp/settings.json" ||
    relative === ".config/goose/.goosehints"
  ) {
    return true;
  }
  return (
    relative.startsWith(".opencode/") ||
    relative.startsWith(".config/opencode/") ||
    relative.startsWith(".cursor/") ||
    relative.startsWith(".windsurf/") ||
    relative.startsWith(".clinerules/") ||
    relative.startsWith(".roo/") ||
    relative.startsWith(".continue/") ||
    relative.startsWith(".goose/") ||
    relative.startsWith(".config/goose/") ||
    relative.startsWith(".zed/") ||
    relative.startsWith(".amp/") ||
    relative.startsWith(".rigswap/generated/")
  );
}

async function listedInState(root: string, relative: string): Promise<boolean> {
  for (const name of ["state.json", "manifest.json"]) {
    const filePath = path.join(root, STATE_DIR, name);
    if (!(await pathExists(filePath))) {
      continue;
    }
    try {
      const parsed = (await readJsonIfExists(filePath)) as { files?: Record<string, string> } | undefined;
      if (parsed?.files && relative in parsed.files) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}
