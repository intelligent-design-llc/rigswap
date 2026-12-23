import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { stringifyFrontmatter } from "../frontmatter.js";
import {
  logicalTierFor,
  mapAgentToolsToPermissions,
  mapPermissions,
  mapSecretValue,
  rewriteModelRef,
  type BackendPreset,
} from "../mappers.js";
import type { PlanItem, PlannedFile, ProjectIR } from "../types.js";

export interface OpenCodeEmission {
  files: PlannedFile[];
  items: PlanItem[];
}

export async function emitOpenCode(ir: ProjectIR, backend: BackendPreset): Promise<OpenCodeEmission> {
  const files: PlannedFile[] = [];
  const items: PlanItem[] = [];

  const config = buildOpenCodeConfig(ir, backend);
  files.push(file(ir.root, "opencode.json", `${JSON.stringify(config, null, 2)}\n`, "partial", ".mcp.json + settings", "OpenCode project config"));
  items.push({
    source: ".mcp.json / .claude/settings.json",
    destination: "opencode.json",
    fidelity: "partial",
    notes: "MCP servers, permissions, and LiteLLM provider wiring.",
  });

  for (const command of ir.commands) {
    const dest = `.opencode/commands/${command.name}.md`;
    const frontmatter: Record<string, unknown> = {};
    if (command.description) frontmatter.description = command.description;
    if (command.agent) frontmatter.agent = command.agent;
    const model = rewriteModelRef(command.model);
    if (model) frontmatter.model = model;
    const rewrittenBody = rewriteClaudeRulePaths(command.body);
    const commandFidelity = command.frontmatterError || rewrittenBody !== command.body ? "partial" : "exact";
    files.push(file(ir.root, dest, stringifyFrontmatter(frontmatter, rewrittenBody), commandFidelity, command.source.path, "Slash command"));
    items.push({
      source: rel(ir.root, command.source.path),
      destination: dest,
      fidelity: commandFidelity,
      notes:
        rewrittenBody !== command.body
          ? "Command body rewritten from `.claude/rules/` paths to AGENTS.md."
          : "Command body and $ARGUMENTS preserved.",
    });
  }

  for (const skill of ir.skills) {
    const dest = `.opencode/skills/${skill.dirName}/SKILL.md`;
    const frontmatter: Record<string, unknown> = {
      name: skill.name,
    };
    if (skill.description) frontmatter.description = skill.description;
    if (skill.disableModelInvocation) frontmatter["disable-model-invocation"] = true;
    const skillFidelity =
      skill.frontmatterError || skill.allowedTools || skill.hooks ? "partial" : "exact";
    files.push(file(ir.root, dest, stringifyFrontmatter(frontmatter, skill.body), skillFidelity, skill.source.path, "Portable skill"));
    items.push({
      source: rel(ir.root, skill.source.path),
      destination: dest,
      fidelity: skillFidelity,
      notes: skill.frontmatterError
        ? "Malformed YAML frontmatter; recovered fields when possible."
        : "SKILL.md copied; Claude-only fields noted in lint.",
    });
    for (const asset of skill.assets) {
      const from = path.join(path.dirname(skill.source.path), asset);
      const content = await readFile(from, "utf8").catch(() => "");
      const mode = await stat(from)
        .then((info) => info.mode & 0o777)
        .catch(() => undefined);
      files.push(
        file(ir.root, `.opencode/skills/${skill.dirName}/${asset}`, content, "exact", from, "Skill asset", mode),
      );
    }
  }

  for (const agent of ir.agents) {
    const dest = `.opencode/agents/${agent.name}.md`;
    const permissions = mapAgentToolsToPermissions(agent.tools);
    const frontmatter: Record<string, unknown> = {
      description: agent.description ?? agent.name,
      mode: "subagent",
    };
    const model = rewriteModelRef(agent.model);
    if (model) frontmatter.model = model;
    if (permissions.length > 0) frontmatter.permissions = permissions;
    files.push(file(ir.root, dest, stringifyFrontmatter(frontmatter, agent.body), "partial", agent.source.path, "Subagent"));
    items.push({
      source: rel(ir.root, agent.source.path),
      destination: dest,
      fidelity: "partial",
      notes: agent.model ? `${agent.model} -> ${logicalTierFor(detect(agent.model))}` : "Claude agent mapped to OpenCode subagent.",
    });
  }

  if (ir.hooks.length > 0) {
    files.push(
      file(
        ir.root,
        ".opencode/plugins/claude-hooks-compat.ts",
        renderHookPlugin(ir),
        "manual",
        ".claude/settings.json",
        "Hook compatibility stub",
      ),
    );
    items.push({
      source: ".claude/settings.json hooks",
      destination: ".opencode/plugins/claude-hooks-compat.ts",
      fidelity: "manual",
      notes: "Claude hooks need a JS/TS plugin; stub includes TODO markers.",
    });
  }

  return { files, items };
}

function buildOpenCodeConfig(ir: ProjectIR, backend: BackendPreset): Record<string, unknown> {
  const servers: Record<string, unknown> = {};
  for (const server of ir.mcpServers) {
    if (server.transport === "stdio" || server.command) {
      const environment: Record<string, string> = {};
      for (const [key, value] of Object.entries(server.env)) {
        environment[key] = mapSecretValue(server.id, key, value).value;
      }
      servers[server.id] = {
        type: "local",
        command: [server.command ?? "", ...server.args].filter(Boolean),
        ...(Object.keys(environment).length > 0 ? { environment } : {}),
      };
    } else {
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(server.headers)) {
        headers[key] = mapSecretValue(server.id, key, value).value;
      }
      servers[server.id] = {
        type: "remote",
        url: server.url ?? "",
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      };
    }
  }

  const defaultTier = logicalTierFor(ir.model?.tier ?? "sonnet");
  const config: Record<string, unknown> = {
    $schema: "https://opencode.ai/config.json",
    model: `litellm/${defaultTier}`,
    providers: {
      litellm: {
        name: "LiteLLM",
        env: ["LITELLM_API_KEY"],
        package: "@opencode/ai/providers/openai-compatible",
        settings: {
          baseURL: "http://127.0.0.1:4000/v1",
          apiKey: "{env:LITELLM_API_KEY}",
        },
        models: {
          "local-fast": { name: "Local fast" },
          "local-coder": { name: "Local coder" },
          "local-reasoning": { name: "Local reasoning" },
        },
      },
    },
  };

  if (Object.keys(servers).length > 0) {
    config.mcp = { servers };
  }
  const permissions = mapPermissions(ir.permissions);
  if (permissions.length > 0) {
    config.permissions = permissions;
  }
  if (ir.instructions.some((doc) => doc.local)) {
    config.instructions = ["AGENTS.md"];
  }
  void backend;
  return config;
}

function renderHookPlugin(ir: ProjectIR): string {
  const lines = [
    'import { Plugin } from "@opencode/plugin";',
    "",
    "/**",
    " * Compatibility stub generated by rigswap.",
    " * Claude Code hooks do not map 1:1 onto OpenCode plugins.",
    " * Review every TODO before enabling this file in production.",
    " */",
    "export default Plugin.define({",
    '  id: "rigswap-claude-hooks-compat",',
    "  async setup(ctx) {",
    "    void ctx;",
  ];
  for (const hook of ir.hooks) {
    lines.push(`    // TODO: Port Claude ${hook.event}${hook.matcher ? ` matcher=${hook.matcher}` : ""}`);
    for (const handler of hook.handlers) {
      const detail = handler.command ?? handler.url ?? handler.type;
      lines.push(`    //   handler type=${handler.type} ${detail}`);
    }
    lines.push(`    // TODO: register the equivalent OpenCode session/tool hook for ${hook.event}`);
  }
  lines.push("  },", "});", "");
  return lines.join("\n");
}

function file(
  root: string,
  relativePath: string,
  content: string,
  fidelity: PlannedFile["fidelity"],
  source: string,
  reason: string,
  mode?: number,
): PlannedFile {
  return {
    path: relativePath,
    absolutePath: path.join(root, relativePath),
    content,
    encoding: "utf8",
    fidelity,
    source,
    target: "opencode",
    reason,
    ...(mode !== undefined ? { mode } : {}),
  };
}

function rewriteClaudeRulePaths(body: string): string {
  return body.replace(/\.claude\/rules\/[^\s)`'"]+/g, "AGENTS.md");
}

function rel(root: string, filePath: string): string {
  return path.relative(root, filePath) || filePath;
}

function detect(model: string | undefined) {
  if (!model) return undefined;
  const value = model.toLowerCase();
  if (value.includes("opus") || value === "opus") return "opus" as const;
  if (value.includes("haiku") || value === "haiku") return "haiku" as const;
  if (value.includes("sonnet") || value === "sonnet") return "sonnet" as const;
  return undefined;
}
