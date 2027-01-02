import path from "node:path";
import { readTextIfExists, writeText } from "../fsutil.js";
import { mergeJsonSettingsFileDetailed, type JsonMergeResult } from "../emitters/json-settings.js";
import { STATE_DIR } from "../version.js";

export interface ManagedState {
  mcpServers: string[];
  permissions: unknown[];
}

export async function readManagedState(root: string): Promise<ManagedState> {
  const text = await readTextIfExists(path.join(root, STATE_DIR, "managed.json"));
  if (!text) {
    return { mcpServers: [], permissions: [] };
  }
  try {
    const parsed = JSON.parse(text) as ManagedState;
    return {
      mcpServers: Array.isArray(parsed.mcpServers) ? parsed.mcpServers : [],
      permissions: Array.isArray(parsed.permissions) ? parsed.permissions : [],
    };
  } catch {
    return { mcpServers: [], permissions: [] };
  }
}

export async function writeManagedState(root: string, state: ManagedState): Promise<void> {
  await writeText(path.join(root, STATE_DIR, "managed.json"), `${JSON.stringify(state, null, 2)}\n`);
}

export async function mergeManagedOpenCode(
  absolutePath: string,
  generated: Record<string, unknown>,
  root = path.dirname(absolutePath),
): Promise<JsonMergeResult> {
  const managed = await readManagedState(root);
  const merged = await mergeJsonSettingsFileDetailed(absolutePath, generated);
  const parsed = JSON.parse(merged.content) as Record<string, unknown>;
  replaceManagedServers(parsed, generated, managed.mcpServers);
  replaceManagedPermissions(parsed, generated, managed.permissions);
  return { content: `${JSON.stringify(parsed, null, 2)}\n`, warnings: merged.warnings };
}

function replaceManagedServers(parsed: Record<string, unknown>, generated: Record<string, unknown>, managedIds: string[]): void {
  const generatedServers = serversOf(generated);
  const currentServers = serversOf(parsed);
  if (!generatedServers || !currentServers) {
    return;
  }
  for (const id of managedIds) {
    if (generatedServers[id] === undefined) {
      delete currentServers[id];
    } else {
      currentServers[id] = generatedServers[id];
    }
  }
}

function replaceManagedPermissions(parsed: Record<string, unknown>, generated: Record<string, unknown>, managed: unknown[]): void {
  if (!Array.isArray(parsed.permissions)) {
    return;
  }
  const managedKeys = new Set(managed.map((item) => JSON.stringify(item)));
  const kept = parsed.permissions.filter((item) => !managedKeys.has(JSON.stringify(item)));
  const nextGenerated = Array.isArray(generated.permissions) ? generated.permissions : [];
  parsed.permissions = [...kept, ...nextGenerated];
}

function serversOf(config: Record<string, unknown>): Record<string, unknown> | undefined {
  const mcp = config.mcp;
  if (!mcp || typeof mcp !== "object" || Array.isArray(mcp)) {
    return undefined;
  }
  const record = mcp as Record<string, unknown>;
  if (record.servers && typeof record.servers === "object" && !Array.isArray(record.servers)) {
    return record.servers as Record<string, unknown>;
  }
  return record;
}
