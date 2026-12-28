import path from "node:path";
import { mergeUnmanagedAgentsMd } from "../managed.js";
import { isRemoteTransport, mapMcpArgs } from "../mcp.js";
import { readTextIfExists } from "../fsutil.js";
import type { McpServer, PlanItem, PlannedFile, ProjectIR } from "../types.js";
import { MANAGED_END, MANAGED_START } from "../version.js";
import { mergeJsonSettingsFile } from "./json-settings.js";

export interface ZedEmission {
  files: PlannedFile[];
  items: PlanItem[];
}

export async function emitZed(ir: ProjectIR): Promise<ZedEmission> {
  const files: PlannedFile[] = [];
  const items: PlanItem[] = [];
  const rulesPath = path.join(ir.root, ".rules");
  const generatedRules = renderRules(ir);
  const existingRules = await readTextIfExists(rulesPath);
  files.push({
    path: ".rules",
    absolutePath: rulesPath,
    content: existingRules ? mergeUnmanagedAgentsMd(existingRules, generatedRules) : generatedRules,
    encoding: "utf8",
    fidelity: "exact",
    source: "instructions",
    target: "zed",
    reason: "Zed project rules",
  });
  items.push({
    source: "instructions",
    destination: ".rules",
    fidelity: ir.rules.length > 0 ? "partial" : "exact",
    notes: "Zed reads .rules as always-on project instructions.",
  });

  const settingsPath = path.join(ir.root, ".zed", "settings.json");
  const contextServers: Record<string, unknown> = {};
  for (const server of ir.mcpServers) {
    contextServers[server.id] = mapZedServer(server);
  }
  files.push({
    path: ".zed/settings.json",
    absolutePath: settingsPath,
    content: await mergeJsonSettingsFile(settingsPath, { context_servers: contextServers }),
    encoding: "utf8",
    fidelity: "partial",
    source: ".mcp.json",
    target: "zed",
    reason: "Zed context servers from canonical MCP",
  });
  items.push({
    source: ".mcp.json",
    destination: ".zed/settings.json",
    fidelity: "partial",
    notes: "MCP servers map to Zed context_servers. ${ENV_VAR} placeholders stay intact.",
  });

  return { files, items };
}

function mapZedServer(server: McpServer): Record<string, unknown> {
  if (!isRemoteTransport(server.transport) && (server.transport === "stdio" || server.command)) {
    return {
      command: server.command ?? "",
      args: mapMcpArgs(server, "codex"),
      ...(Object.keys(server.env).length > 0 ? { env: keepEnvPlaceholders(server.env) } : {}),
    };
  }
  return {
    url: server.url ?? "",
    ...(Object.keys(server.headers).length > 0 ? { headers: keepEnvPlaceholders(server.headers) } : {}),
  };
}

function keepEnvPlaceholders(values: Record<string, string>): Record<string, string> {
  const mapped: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    mapped[key] = value;
  }
  return mapped;
}

function renderRules(ir: ProjectIR): string {
  const parts = [MANAGED_START, "# Project rules", ""];
  for (const doc of ir.instructions.filter((item) => !item.local && item.source.scope === "repo")) {
    parts.push(doc.content.trimEnd(), "");
  }
  if (ir.rules.length > 0) {
    parts.push("## Rules", "");
    for (const rule of ir.rules) {
      const scope = rule.paths.length > 0 ? ` (${rule.paths.join(", ")})` : "";
      parts.push(`### ${rule.name}${scope}`, "", rule.body.trimEnd(), "");
    }
  }
  parts.push(MANAGED_END, "");
  return parts.join("\n");
}
