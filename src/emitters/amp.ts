import path from "node:path";
import { isRemoteTransport, mapMcpArgs } from "../mcp.js";
import type { McpServer, PlanItem, PlannedFile, ProjectIR } from "../types.js";
import { mergeJsonSettingsFile } from "./json-settings.js";

export interface AmpEmission {
  files: PlannedFile[];
  items: PlanItem[];
}

export async function emitAmp(ir: ProjectIR): Promise<AmpEmission> {
  const files: PlannedFile[] = [];
  const items: PlanItem[] = [];
  const settingsPath = path.join(ir.root, ".amp", "settings.json");
  const mcpServers: Record<string, unknown> = {};
  for (const server of ir.mcpServers) {
    mcpServers[server.id] = mapAmpServer(server);
  }
  files.push({
    path: ".amp/settings.json",
    absolutePath: settingsPath,
    content: await mergeJsonSettingsFile(settingsPath, { "amp.mcpServers": mcpServers }),
    encoding: "utf8",
    fidelity: "partial",
    source: ".mcp.json",
    target: "amp",
    reason: "Amp MCP servers from canonical harness",
  });
  items.push({
    source: ".mcp.json",
    destination: ".amp/settings.json",
    fidelity: "partial",
    notes: "MCP servers map to amp.mcpServers. Instructions stay in shared AGENTS.md.",
  });
  items.push({
    source: "AGENTS.md",
    destination: "AGENTS.md",
    fidelity: "exact",
    notes: "Amp reads the shared AGENTS.md instructions file.",
  });
  return { files, items };
}

function mapAmpServer(server: McpServer): Record<string, unknown> {
  if (!isRemoteTransport(server.transport) && (server.transport === "stdio" || server.command)) {
    return {
      command: server.command ?? "",
      args: mapMcpArgs(server, "codex"),
      ...(Object.keys(server.env).length > 0 ? { env: { ...server.env } } : {}),
    };
  }
  return {
    url: server.url ?? "",
    ...(Object.keys(server.headers).length > 0 ? { headers: { ...server.headers } } : {}),
  };
}
