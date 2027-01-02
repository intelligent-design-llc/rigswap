import { stat } from "node:fs/promises";
import { readSkillAsset } from "../fsutil.js";
import path from "node:path";
import { stringifyFrontmatter } from "../frontmatter.js";
import {
  detectLogicalTier,
  logicalTierFromModel,
  mapAgentToolsToPermissions,
  mapPermissions,
  permissionsToV1,
  projectDenyPermissions,
  rewriteModelRef,
  type BackendPreset,
} from "../mappers.js";
import type { OpenCodeVersion, PlanItem, PlannedFile, ProjectIR } from "../types.js";
import type { PathScope } from "../permissions/paths.js";
import {
  isRemoteTransport,
  mapMcpArgs,
  mapMcpEnv,
  mapMcpHeaders,
  mapMcpUrl,
  mapOauthPlaceholders,
} from "../mcp.js";
import { assertSafeEmittedName, assertSafeRelativeAssetPath } from "../pathsafety.js";
import { hookPluginHasPartialEvents, renderClaudeHooksPlugin } from "./hooks-plugin.js";

export interface OpenCodeEmission {
  files: PlannedFile[];
  items: PlanItem[];
}

export async function emitOpenCode(
  ir: ProjectIR,
  backend: BackendPreset,
  version: OpenCodeVersion = "v2",
): Promise<OpenCodeEmission> {
  const files: PlannedFile[] = [];
  const items: PlanItem[] = [];

  const projectIr =
    ir.scope === "all"
      ? {
          ...ir,
          mcpServers: ir.mcpServers.filter((server) => server.source.scope !== "global"),
          permissions: ir.repoPermissions ?? ir.permissions,
        }
      : ir;
  const config = buildOpenCodeConfig(projectIr, backend, version);
  const projectConfigPath = path.join(ir.root, "opencode.json");
  files.push(
    file(
      ir.root,
      "opencode.json",
      `${JSON.stringify(config, null, 2)}\n`,
      "partial",
      ".mcp.json + settings",
      `OpenCode ${version} project config`,
      undefined,
      version,
    ),
  );
  const globalServers = ir.scope === "all" ? ir.mcpServers.filter((server) => server.source.scope === "global") : [];
  const globalPermissions = ir.globalPermissions ?? { allow: [], ask: [], deny: [] };
  const hasGlobalPermissions =
    globalPermissions.allow.length + globalPermissions.ask.length + globalPermissions.deny.length > 0;
  if (
    ir.scope === "all" &&
    (globalServers.length > 0 || ir.instructions.some((doc) => doc.source.scope === "global") || hasGlobalPermissions)
  ) {
    const globalConfig = buildOpenCodeConfig(
      { ...ir, mcpServers: globalServers, permissions: globalPermissions },
      backend,
      version,
      "user",
    );
    const globalPath = path.join(ir.homeDir, ".config", "opencode", "opencode.json");
    files.push({
      path: "~/.config/opencode/opencode.json",
      absolutePath: globalPath,
      content: `${JSON.stringify(globalConfig, null, 2)}\n`,
      encoding: "utf8",
      fidelity: "partial",
      source: "~/.claude.json",
      target: "opencode",
      reason: "OpenCode user-level MCP and model config",
      opencodeVersion: version,
    });
    items.push({
      source: "~/.claude.json",
      destination: "~/.config/opencode/opencode.json",
      fidelity: "partial",
      notes: "Global MCP and model routing go to ~/.config/opencode/opencode.json.",
    });
  }
  items.push({
    source: "MCP and permission sources",
    destination: "opencode.json",
    fidelity: "partial",
    notes: `MCP servers, permissions, and LiteLLM provider wiring for OpenCode ${version}.`,
  });

  for (const command of ir.commands) {
    const dest = commandDestination(ir, command.source.scope, command.name);
    const frontmatter: Record<string, unknown> = {};
    if (command.description) frontmatter.description = command.description;
    if (command.agent) frontmatter.agent = command.agent;
    const model = rewriteModelRef(command.model);
    if (model) frontmatter.model = model;
    const rewrittenBody = rewriteClaudeRulePaths(command.body);
    const bangCommand = /!`[^`]+`/.test(command.body);
    const commandFidelity = command.frontmatterError || rewrittenBody !== command.body || bangCommand ? "partial" : "exact";
    files.push(
      plannedAsset(ir, dest, stringifyFrontmatter(frontmatter, rewrittenBody), commandFidelity, command.source.path, "Slash command"),
    );
    items.push({
      source: rel(ir.root, command.source.path),
      destination: dest.path,
      fidelity: commandFidelity,
      notes:
        bangCommand
          ? "Claude inline dynamic shell syntax (!`cmd`) is not portable and needs a manual rewrite."
          : rewrittenBody !== command.body
            ? "Command body rewritten from `.claude/rules/` paths to AGENTS.md."
            : "Command body and $ARGUMENTS preserved.",
    });
  }

  for (const skill of ir.skills) {
    const dest = skillDestination(ir, skill.source.scope, skill.dirName, "SKILL.md");
    const frontmatter: Record<string, unknown> = {
      name: skill.name,
    };
    if (skill.description) frontmatter.description = skill.description;
    if (skill.disableModelInvocation) frontmatter["disable-model-invocation"] = true;
    const skillFidelity =
      skill.frontmatterError || skill.allowedTools || skill.hooks ? "partial" : "exact";
    files.push(
      plannedAsset(ir, dest, stringifyFrontmatter(frontmatter, skill.body), skillFidelity, skill.source.path, "Portable skill"),
    );
    items.push({
      source: rel(ir.root, skill.source.path),
      destination: dest.path,
      fidelity: skillFidelity,
      notes: skill.frontmatterError
        ? "Malformed YAML frontmatter; recovered fields when possible."
        : "SKILL.md copied; Claude-only fields noted in lint.",
    });
    for (const asset of skill.assets) {
      const from = path.join(path.dirname(skill.source.path), asset);
      const assetFile = await readSkillAsset(from).catch(() => ({ encoding: "utf8" as const, content: "" }));
      const mode = await stat(from)
        .then((info) => info.mode & 0o777)
        .catch(() => undefined);
      const assetDest = skillDestination(ir, skill.source.scope, skill.dirName, asset);
      files.push(plannedAsset(ir, assetDest, assetFile.content, "exact", from, "Skill asset", mode, assetFile.encoding));
    }
  }

  const projectDenies = [
    ...projectDenyPermissions(ir.scope === "all" ? (ir.repoPermissions ?? ir.permissions) : ir.permissions, ir.scope === "global" ? "user" : "project"),
    ...(ir.scope === "all" ? projectDenyPermissions(ir.globalPermissions ?? { allow: [], ask: [], deny: [] }, "user") : []),
  ];
  for (const agent of ir.agents) {
    const dest = agentDestination(ir, agent.source.scope, agent.name);
    const permissions = mapAgentToolsToPermissions(agent.tools, projectDenies, version, agent.source.scope === "global" ? "user" : "project");
    const frontmatter: Record<string, unknown> = {
      description: agent.description ?? agent.name,
      mode: "subagent",
    };
    const model = rewriteModelRef(agent.model);
    if (model) frontmatter.model = model;
    if (permissions.length > 0) {
      if (version === "v1") {
        frontmatter.permission = permissionsToV1(permissions);
      } else {
        frontmatter.permissions = permissions;
      }
    }
    files.push({
      ...plannedAsset(ir, dest, stringifyFrontmatter(frontmatter, agent.body), "partial", agent.source.path, "Subagent"),
      opencodeVersion: version,
    });
    items.push({
      source: rel(ir.root, agent.source.path),
      destination: dest.path,
      fidelity: "partial",
      notes: agent.model ? `${agent.model} -> ${detectLogicalTier(agent.model) ?? "local-coder"}` : "Claude agent mapped to OpenCode subagent.",
    });
  }

  if (ir.hooks.length > 0) {
    const partial = hookPluginHasPartialEvents(ir.hooks);
    files.push(
      file(
        ir.root,
        ".opencode/plugins/claude-hooks-compat.ts",
        renderClaudeHooksPlugin(ir.hooks, version),
        partial ? "manual" : "partial",
        ".claude/settings.json",
        "Claude command hook compatibility plugin",
      ),
    );
    items.push({
      source: ".claude/settings.json hooks",
      destination: ".opencode/plugins/claude-hooks-compat.ts",
      fidelity: partial ? "manual" : "partial",
      notes: partial
        ? "Command and HTTP PreToolUse/PostToolUse hooks execute; prompt hooks and some lifecycle events stay [PARTIAL]."
        : "Claude command and HTTP hooks run through the OpenCode compatibility plugin.",
    });
  }

  void backend;
  return {
    files: files.map((planned) => (planned.target === "opencode" ? { ...planned, opencodeVersion: version } : planned)),
    items,
  };
}

function buildOpenCodeConfig(
  ir: ProjectIR,
  backend: BackendPreset,
  version: OpenCodeVersion,
  scope: PathScope = ir.scope === "global" ? "user" : "project",
): Record<string, unknown> {
  const servers = buildMcpServers(ir);
  const defaultTier = logicalTierFromModel(ir.model);
  const permissions = mapPermissions(ir.permissions, scope).map((rule) =>
    version === "v1"
      ? { ...rule, action: rule.action === "shell" ? "bash" : rule.action === "subagent" ? "task" : rule.action }
      : rule,
  );

  const config: Record<string, unknown> = {
    $schema: "https://opencode.ai/config.json",
    model: `litellm/${defaultTier}`,
  };

  if (version === "v1") {
    config.provider = {
      litellm: {
        npm: "@ai-sdk/openai-compatible",
        name: "LiteLLM",
        options: {
          baseURL: "http://127.0.0.1:4000/v1",
          apiKey: "{env:LITELLM_API_KEY}",
        },
        models: {
          "local-fast": { name: "Local fast" },
          "local-coder": { name: "Local coder" },
          "local-reasoning": { name: "Local reasoning" },
        },
      },
    };
    if (Object.keys(servers).length > 0) {
      config.mcp = servers;
    }
    if (permissions.length > 0) {
      config.permission = permissionsToV1(permissions);
    }
  } else {
    config.providers = {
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
    };
    if (Object.keys(servers).length > 0) {
      config.mcp = { servers };
    }
    if (permissions.length > 0) {
      config.permissions = permissions;
    }
  }

  const instructions = instructionFiles(ir);
  if (instructions.length > 0) {
    config.instructions = instructions;
  }
  void backend;
  return config;
}

function instructionFiles(ir: ProjectIR): string[] {
  if (!ir.instructions.some((doc) => doc.local)) {
    return [];
  }
  return ["AGENTS.md", "AGENTS.local.md"];
}

function buildMcpServers(ir: ProjectIR): Record<string, unknown> {
  const servers: Record<string, unknown> = {};
  for (const server of ir.mcpServers) {
    if (!isRemoteTransport(server.transport) && (server.transport === "stdio" || server.command)) {
      const environment = mapMcpEnv(server, "opencode");
      const command = [server.command ?? "", ...mapMcpArgs(server, "opencode")].filter(Boolean);
      servers[server.id] = {
        type: "local",
        command,
        ...(Object.keys(environment).length > 0 ? { environment } : {}),
        ...(server.cwd ? { cwd: server.cwd } : {}),
        ...(server.disabled ? { disabled: true } : {}),
      };
    } else {
      const headers = mapMcpHeaders(server, "opencode");
      const oauth = mapOauthPlaceholders(server, "opencode");
      const hasAuthHeader = Object.keys(headers).some((key) => key.toLowerCase() === "authorization");
      servers[server.id] = {
        type: "remote",
        url: mapMcpUrl(server, "opencode"),
        ...(server.transport === "sse" ? { transport: "sse" } : {}),
        ...(server.transport === "streamable-http" || server.transport === "http"
          ? { transport: "streamable-http" }
          : {}),
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        ...(oauth ? { oauth } : hasAuthHeader ? { oauth: false } : {}),
        ...(server.disabled ? { disabled: true } : {}),
      };
    }
  }
  return servers;
}

interface AssetDest {
  path: string;
  absolutePath: string;
}

function commandDestination(ir: ProjectIR, scope: "repo" | "global", name: string): AssetDest {
  const safeName = assertSafeEmittedName(name, "command name");
  if (scope === "global") {
    return {
      path: `~/.config/opencode/commands/${safeName}.md`,
      absolutePath: path.join(ir.homeDir, ".config", "opencode", "commands", ...`${safeName}.md`.split("/")),
    };
  }
  return {
    path: `.opencode/commands/${safeName}.md`,
    absolutePath: path.join(ir.root, ".opencode", "commands", ...`${safeName}.md`.split("/")),
  };
}

function skillDestination(
  ir: ProjectIR,
  scope: "repo" | "global",
  dirName: string,
  asset: string,
): AssetDest {
  const safeDir = assertSafeEmittedName(dirName, "skill dirName");
  const safeAsset = assertSafeRelativeAssetPath(asset, "skill asset");
  if (scope === "global") {
    return {
      path: `~/.config/opencode/skills/${safeDir}/${safeAsset}`,
      absolutePath: path.join(ir.homeDir, ".config", "opencode", "skills", ...safeDir.split("/"), ...safeAsset.split("/")),
    };
  }
  return {
    path: `.opencode/skills/${safeDir}/${safeAsset}`,
    absolutePath: path.join(ir.root, ".opencode", "skills", ...safeDir.split("/"), ...safeAsset.split("/")),
  };
}

function agentDestination(ir: ProjectIR, scope: "repo" | "global", name: string): AssetDest {
  const safeName = assertSafeEmittedName(name, "subagent name");
  if (scope === "global") {
    return {
      path: `~/.config/opencode/agents/${safeName}.md`,
      absolutePath: path.join(ir.homeDir, ".config", "opencode", "agents", ...`${safeName}.md`.split("/")),
    };
  }
  return {
    path: `.opencode/agents/${safeName}.md`,
    absolutePath: path.join(ir.root, ".opencode", "agents", ...`${safeName}.md`.split("/")),
  };
}

function plannedAsset(
  ir: ProjectIR,
  dest: AssetDest,
  content: string,
  fidelity: PlannedFile["fidelity"],
  source: string,
  reason: string,
  mode?: number,
  encoding: PlannedFile["encoding"] = "utf8",
): PlannedFile {
  return {
    path: dest.path,
    absolutePath: dest.absolutePath,
    content,
    encoding,
    fidelity,
    source,
    target: "opencode",
    reason,
    ...(mode !== undefined ? { mode } : {}),
  };
}

function file(
  root: string,
  relativePath: string,
  content: string,
  fidelity: PlannedFile["fidelity"],
  source: string,
  reason: string,
  mode?: number,
  opencodeVersion?: OpenCodeVersion,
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
    ...(opencodeVersion ? { opencodeVersion } : {}),
    ...(mode !== undefined ? { mode } : {}),
  };
}

export function rewriteClaudeRulePaths(body: string): string {
  const rewritten = body.replace(/\.claude\/rules(?:\/[^\s)`'"]*)?(?![A-Za-z0-9_-])/g, "AGENTS.md");
  return rewritten
    .replace(/(`?)AGENTS\.md\1(?:\s*(?:,|and|&)\s*`?AGENTS\.md`?)+/gi, "$1AGENTS.md$1")
    .replace(/(`?)AGENTS\.md\1(?:\s+\1AGENTS\.md\1)+/g, "$1AGENTS.md$1");
}

function rel(root: string, filePath: string): string {
  return path.relative(root, filePath) || filePath;
}

