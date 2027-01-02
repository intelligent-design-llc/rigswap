import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import { parseFrontmatter } from "../frontmatter.js";
import { listFilesRecursive, pathExists, readJsonIfExists, readTextIfExists } from "../fsutil.js";
import { STATE_DIR } from "../version.js";
import { detectOpenCodeVersion, runBinary } from "../opencode-version.js";
import { findSecretsInText, looksLikeSecretValue } from "../secrets.js";
import { validateManifestText } from "../schema.js";
import { loadHarness } from "../harness/load.js";
import type { LintFinding, OpenCodeVersion, OpenCodeVersionRequest, PlannedFile, ProjectIR, RunManifest } from "../types.js";
import type { Workspace } from "./workspace.js";
import { resolveWorkspace } from "./workspace.js";
import { findInstructionCoexistence } from "../coexist.js";
import { DEFAULT_TOOL_LINT_TARGETS, findToolNameHits } from "../tool-names.js";
import { classifyRule, enforcementFindings } from "../permissions/enforce.js";
import { denyWasEmitted, planMigration } from "./plan.js";
import { scanProject } from "./scan.js";
import { scanFromManifest } from "./sync.js";

export interface VerifyResult {
  ok: boolean;
  findings: LintFinding[];
  enforcement?: Array<{ rule: string; effect?: string; target: string; status: string; note: string; unblocked: string[] }>;
}

const GENERATED_CANDIDATES = [
  "AGENTS.md",
  "opencode.json",
  ".codex/config.toml",
  "litellm-config.yaml",
  "llama-swap.yaml",
  ".cursor/mcp.json",
  ".aider.conf.yml",
  "CONVENTIONS.md",
  ".windsurf/mcp_config.json",
  ".roo/mcp.json",
  ".continue/config.yaml",
  ".goose/config.yaml",
  ".goosehints",
  ".codex/AGENTS.md",
  ".rules",
  ".zed/settings.json",
  ".amp/settings.json",
  ".config/zed/settings.json",
  ".config/amp/settings.json",
  "rigswap.yaml",
];

export async function verifyProject(
  root: string,
  options: {
    opencodeVersion?: OpenCodeVersionRequest;
    pathEnv?: string;
    homeDir?: string;
    offline?: boolean;
    workspace?: Workspace;
  } = {},
): Promise<VerifyResult> {
  const findings: LintFinding[] = [];
  const workspace = options.workspace ?? resolveWorkspace(root, { ...(options.homeDir ? { home: options.homeDir } : {}) });
  const resolved = workspace.root;
  const managed = await readManagedFiles(resolved);

  const manifestText = await readTextIfExists(workspace.manifestPath);
  if (manifestText !== undefined) {
    findings.push(...(await validateManifestText(manifestText, workspace.manifestLabel)));
    try {
      const loaded = await loadHarness(workspace.manifestPath, {
        root: workspace.root,
        ...(options.offline ? { offline: true } : {}),
      });
      findings.push(...loaded.findings.filter((finding) => finding.id !== "invalid-manifest-schema"));
    } catch (error) {
      findings.push({
        id: "extends-resolution",
        severity: "error",
        path: workspace.manifestLabel,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  for (const relative of GENERATED_CANDIDATES) {
    if (managed && !managed.has(relative)) {
      continue;
    }
    const filePath = path.join(resolved, relative);
    if (!(await pathExists(filePath))) {
      continue;
    }
    const text = (await readTextIfExists(filePath)) ?? "";
    findings.push(...validateFile(relative, text));
    findings.push(...secretLeaks(relative, text));
  }

  const generatedDirs = [
    path.join(resolved, ".opencode"),
    path.join(resolved, ".agents"),
    path.join(resolved, ".cursor"),
    path.join(resolved, ".windsurf"),
    path.join(resolved, ".clinerules"),
    path.join(resolved, ".roo"),
    path.join(resolved, ".continue"),
    path.join(resolved, ".goose"),
    path.join(resolved, ".codex"),
    path.join(resolved, ".config", "opencode"),
    path.join(resolved, ".config", "goose"),
    path.join(resolved, ".config", "zed"),
    path.join(resolved, ".config", "amp"),
    path.join(resolved, ".zed"),
    path.join(resolved, ".amp"),
    path.join(resolved, ".rigswap", "generated"),
  ];
  for (const dir of generatedDirs) {
    for (const file of await listFilesRecursive(dir)) {
      const relative = path.relative(resolved, file).split(path.sep).join("/");
      if (managed && !managed.has(relative)) {
        continue;
      }
      const text = (await readTextIfExists(file)) ?? "";
      if (file.endsWith(".md") || file.endsWith(".mdc")) {
        const parsed = parseFrontmatter(text);
        if (parsed.error) {
          findings.push({
            id: "invalid-frontmatter",
            severity: "error",
            path: relative,
            message: parsed.error,
          });
        }
      }
      if (file.endsWith(".json") || file.endsWith(".yml") || file.endsWith(".yaml")) {
        findings.push(...validateFile(relative, text));
      }
      if (relative.replace(/\\/g, "/").includes(".windsurf/rules/") && text.length > 12_000) {
        findings.push({
          id: "windsurf-rule-size",
          severity: "warning",
          path: relative,
          message: "Generated Windsurf rule exceeds the 12000 character limit.",
        });
      }
      findings.push(...secretLeaks(relative, text));
    }
  }

  findings.push(...(await verifyWithOpenCode(resolved, { ...options, homeDir: workspace.homeDir, scope: workspace.global ? "global" : workspace.scanScope })));
  findings.push(...(await findInstructionCoexistence(resolved)));
  findings.push(...(await verifyGeneratedToolNames(resolved, managed)));
  findings.push(...(await verifyCodexPermissionCarryover(resolved)));
  const enforcement = await verifyPermissionEnforcement(workspace, resolved, Boolean(options.offline));
  findings.push(...enforcementFindings(enforcement));

  const ok = findings.every((finding) => finding.severity !== "error");
  return {
    ok,
    findings,
    enforcement: enforcement.map((item) => ({
      rule: item.rule,
      effect: item.effect,
      target: item.target,
      status: item.status,
      note: item.note,
      unblocked: item.unblocked,
    })),
  };
}

async function verifyPermissionEnforcement(
  workspace: Workspace,
  root: string,
  offline: boolean,
): Promise<ReturnType<typeof classifyRule>[]> {
  try {
    const manifestText = await readTextIfExists(workspace.manifestPath);
    if (manifestText) {
      const loaded = await loadHarness(workspace.manifestPath, { root, ...(offline ? { offline: true } : {}) });
      const scan = await scanFromManifest(root, loaded.resolved, workspace.homeDir, {
        manifestPath: workspace.manifestPath,
        scope: workspace.global ? "global" : workspace.scanScope,
      });
      const plan = await planMigration(scan, {
        preset: loaded.resolved.preset,
        backend: loaded.resolved.backend.id,
        target: loaded.resolved.targets.join(","),
        endpoint: loaded.resolved.backend.endpoint,
      });
      return requireCurrentTargetDenies((plan.enforcement ?? []).map(toClassifyResult), scan.ir, root, workspace);
    }
    const scanScope = workspace.global ? "global" : workspace.scanScope;
    const scanRoot = workspace.global ? workspace.homeDir : root;
    const scan = await scanProject(scanRoot, scanScope, workspace.homeDir, "auto");
    const targets: string[] = [];
    if (await pathExists(path.join(root, "opencode.json"))) targets.push("opencode");
    if (await pathExists(path.join(root, ".codex", "config.toml"))) targets.push("codex");
    if (await pathExists(path.join(root, ".cursor", "cli.json"))) targets.push("cursor");
    if (scanScope === "all" || scanScope === "global") {
      if (await pathExists(path.join(workspace.homeDir, ".config", "opencode", "opencode.json"))) targets.push("opencode");
      if (await pathExists(path.join(workspace.homeDir, ".codex", "config.toml"))) targets.push("codex");
    }
    const uniqueTargets = [...new Set(targets)];
    if (uniqueTargets.length === 0) {
      return [];
    }
    const plan = await planMigration(scan, {
      preset: "portable-all",
      backend: "llama-swap",
      target: uniqueTargets.join(","),
    });
    return requireCurrentTargetDenies((plan.enforcement ?? []).map(toClassifyResult), scan.ir, root, workspace);
  } catch {
    return [];
  }
}

async function requireCurrentTargetDenies(
  results: ReturnType<typeof classifyRule>[],
  ir: ProjectIR,
  root: string,
  workspace: Workspace,
): Promise<ReturnType<typeof classifyRule>[]> {
  const files = await readCurrentTargetFiles(root, workspace);
  return results.map((item) => {
    if (item.effect !== "deny" || item.status !== "ENFORCED") {
      return item;
    }
    if (denyWasEmitted(item, files, ir)) {
      return item;
    }
    return {
      ...item,
      status: "UNENFORCED",
      note: "The current target file does not contain this deny.",
    };
  });
}

async function readCurrentTargetFiles(root: string, workspace: Workspace): Promise<PlannedFile[]> {
  const files: PlannedFile[] = [];
  const scanScope = workspace.global ? "global" : workspace.scanScope;
  const candidates: Array<{ path: string; absolutePath: string; target: PlannedFile["target"] }> = [];
  if (scanScope !== "global") {
    candidates.push(
      { path: "opencode.json", absolutePath: path.join(root, "opencode.json"), target: "opencode" },
      { path: ".codex/config.toml", absolutePath: path.join(root, ".codex", "config.toml"), target: "codex" },
      { path: ".cursor/cli.json", absolutePath: path.join(root, ".cursor", "cli.json"), target: "cursor" },
    );
    for (const file of await listFilesRecursive(path.join(root, ".codex", "rules"))) {
      candidates.push({ path: path.relative(root, file), absolutePath: file, target: "codex" });
    }
  }
  if (scanScope === "all" || scanScope === "global") {
    candidates.push(
      {
        path: ".config/opencode/opencode.json",
        absolutePath: path.join(workspace.homeDir, ".config", "opencode", "opencode.json"),
        target: "opencode",
      },
      {
        path: ".codex/config.toml",
        absolutePath: path.join(workspace.homeDir, ".codex", "config.toml"),
        target: "codex",
      },
    );
    for (const file of await listFilesRecursive(path.join(workspace.homeDir, ".codex", "rules"))) {
      candidates.push({ path: file, absolutePath: file, target: "codex" });
    }
  }
  for (const candidate of candidates) {
    const content = await readTextIfExists(candidate.absolutePath);
    if (content === undefined) {
      continue;
    }
    files.push({
      path: candidate.path,
      absolutePath: candidate.absolutePath,
      content,
      encoding: "utf8",
      fidelity: "partial",
      source: "disk",
      target: candidate.target,
      reason: "current target file",
    });
  }
  return files;
}

function toClassifyResult(item: {
  rule: string;
  effect?: string;
  target: string;
  status: string;
  note: string;
  unblocked: string[];
}): ReturnType<typeof classifyRule> {
  return {
    rule: item.rule,
    effect: item.effect === "allow" || item.effect === "ask" || item.effect === "deny" ? item.effect : "deny",
    target: item.target as "opencode" | "codex" | "cursor",
    status: item.status as "ENFORCED" | "PARTIAL" | "UNENFORCED",
    unblocked: item.unblocked ?? [],
    note: item.note,
  };
}

async function verifyGeneratedToolNames(
  root: string,
  managed: Set<string> | undefined,
): Promise<LintFinding[]> {
  const findings: LintFinding[] = [];
  const candidates = ["AGENTS.md", "CONVENTIONS.md", ".goosehints", ".rules"];
  const generatedMarkdown: string[] = [];
  for (const relative of candidates) {
    generatedMarkdown.push(relative);
  }
  for (const dir of [".opencode", ".agents", ".cursor", ".windsurf", ".clinerules", ".continue", ".codex"]) {
    for (const file of await listFilesRecursive(path.join(root, dir))) {
      if (file.endsWith(".md") || file.endsWith(".mdc")) {
        generatedMarkdown.push(path.relative(root, file).split(path.sep).join("/"));
      }
    }
  }
  for (const relative of [...new Set(generatedMarkdown)]) {
    if (managed && !managed.has(relative) && !relative.startsWith(".opencode/") && !relative.startsWith(".agents/")) {
      continue;
    }
    const filePath = path.join(root, relative);
    const text = await readTextIfExists(filePath);
    if (!text) {
      continue;
    }
    const grouped = new Map<string, { line: number; tool: string; targets: string[] }>();
    for (const hit of findToolNameHits(text, DEFAULT_TOOL_LINT_TARGETS)) {
      if (isGeneratedGuidanceLine(text, hit.line)) {
        continue;
      }
      const key = `${hit.line}:${hit.tool}`;
      const current = grouped.get(key) ?? { line: hit.line, tool: hit.tool, targets: [] };
      if (!current.targets.includes(hit.target)) {
        current.targets.push(hit.target);
      }
      grouped.set(key, current);
    }
    for (const group of grouped.values()) {
      findings.push({
        id: "harness-tool-name",
        severity: "warning",
        path: relative,
        line: group.line,
        tool: group.tool,
        target: group.targets.join(","),
        message: `Line ${group.line}: \`${group.tool}\` is not a native tool on ${group.targets.join(", ")}.`,
        hint: "Preview replacements with `rigswap plan --rewrite-tools` before rewriting generated files.",
      });
    }
  }
  return findings;
}

function isGeneratedGuidanceLine(text: string, line: number): boolean {
  const lines = text.split(/\r?\n/);
  let section = "";
  for (let index = 0; index < line && index < lines.length; index += 1) {
    const heading = lines[index]?.match(/^##\s+(.+)$/);
    if (heading?.[1]) {
      section = heading[1].trim().toLowerCase();
    }
  }
  const current = lines[line - 1] ?? "";
  return section === "permissions" || section === "subagents" || /^Tools:\s*/i.test(current);
}

async function verifyCodexPermissionCarryover(root: string): Promise<LintFinding[]> {
  const settingsPath = path.join(root, ".claude", "settings.json");
  const settingsText = await readTextIfExists(settingsPath);
  if (!settingsText) {
    return [];
  }
  let deny: string[] = [];
  try {
    const parsed = JSON.parse(settingsText) as { permissions?: { deny?: unknown } };
    deny = Array.isArray(parsed.permissions?.deny) ? parsed.permissions.deny.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
  if (deny.length === 0) {
    return [];
  }
  if (!(await pathExists(path.join(root, ".codex", "config.toml"))) && !(await pathExists(path.join(root, ".codex", "rules", "rigswap.rules")))) {
    return [];
  }
  const agents = (await readTextIfExists(path.join(root, "AGENTS.md"))) ?? "";
  const toml = (await readTextIfExists(path.join(root, ".codex", "config.toml"))) ?? "";
  const rules = (await readTextIfExists(path.join(root, ".codex", "rules", "rigswap.rules"))) ?? "";
  const missing = deny.filter((rule) => !agents.includes(rule) && !toml.includes(rule) && !rules.includes(rule.replace(/^Bash\(|\)$/g, "").replace(/\*+$/, "")));
  if (missing.length === 0 && (toml.includes("deny") || rules.includes("forbidden") || agents.includes("Permissions"))) {
    return [
      {
        id: "codex-permissions-partial",
        severity: "warning",
        path: "AGENTS.md",
        message: "Codex permission mapping is partial; deny rules were preserved as guidance and policy where possible.",
        hint: "Review AGENTS.md and .codex policy files to confirm every deny rule is enforced.",
      },
    ];
  }
  if (missing.length === 0) {
    return [];
  }
  return [
    {
      id: "codex-deny-missing",
      severity: "warning",
      path: settingsPath,
      message: `Deny rules were not fully preserved for Codex: ${missing.join(", ")}.`,
      hint: "Re-run migrate with --target codex and review AGENTS.md plus .codex policy files.",
    },
  ];
}

async function verifyWithOpenCode(
  root: string,
  options: {
    opencodeVersion?: OpenCodeVersionRequest;
    pathEnv?: string;
    homeDir?: string;
    scope?: "repo" | "global" | "all";
  },
): Promise<LintFinding[]> {
  const findings: LintFinding[] = [];
  const configs = [path.join(root, "opencode.json")];
  if ((options.scope === "all" || options.scope === "global") && options.homeDir) {
    configs.push(path.join(options.homeDir, ".config", "opencode", "opencode.json"));
  }
  const requested = options.opencodeVersion ?? "auto";
  for (const configPath of configs) {
    if (!(await pathExists(configPath))) {
      continue;
    }
    const text = (await readTextIfExists(configPath)) ?? "";
    const emitted = detectEmittedVersion(text);
    const detection = await detectOpenCodeVersion({
      requested: requested === "auto" ? emitted : requested,
      ...(options.pathEnv ? { pathEnv: options.pathEnv } : {}),
    });
    if (requested !== "auto" && requested !== emitted) {
      findings.push({
        id: "opencode-version-mismatch",
        severity: "error",
        path: configPath,
        message: `verify --opencode-version ${requested} does not match the emitted ${emitted} config.`,
      });
      continue;
    }
    if (!detection.binary) {
      continue;
    }
    const isolatedHome = await mkdtemp(path.join(os.tmpdir(), "rigswap-verify-home-"));
    try {
      const { stdout, stderr } = await runBinary(detection.binary, ["debug", "config", "--pure"], {
        cwd: path.dirname(configPath),
        timeout: 8000,
        env: {
          ...process.env,
          ...(options.pathEnv ? { PATH: options.pathEnv } : {}),
          HOME: isolatedHome,
          USERPROFILE: isolatedHome,
          OPENCODE_CONFIG: configPath,
        },
      });
      const output = `${stdout}\n${stderr}`.trim();
      findings.push({
        id: "opencode-debug-config",
        severity: "info",
        path: configPath,
        message: `${path.basename(detection.binary)} debug config accepted ${path.basename(configPath)}.`,
        ...(output ? { hint: output.slice(0, 240) } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const timedOut =
        (error instanceof Error && "code" in error && String((error as { code?: string }).code) === "ETIMEDOUT") ||
        /timed out/i.test(message);
      findings.push({
        id: "opencode-debug-config",
        severity: timedOut ? "warning" : "error",
        path: configPath,
        message: timedOut
          ? `OpenCode validation timed out for ${path.basename(configPath)}.`
          : `OpenCode rejected ${path.basename(configPath)}: ${message}`,
      });
    } finally {
      await rm(isolatedHome, { recursive: true, force: true });
    }
  }
  const agentDirs = [path.join(root, ".opencode", "agents")];
  if ((options.scope === "all" || options.scope === "global") && options.homeDir) {
    agentDirs.push(path.join(options.homeDir, ".config", "opencode", "agents"));
  }
  const expected = requested === "auto" ? undefined : requested;
  if (expected) {
    for (const dir of agentDirs) {
      for (const file of await listFilesRecursive(dir)) {
        if (!file.endsWith(".md")) {
          continue;
        }
        const text = (await readTextIfExists(file)) ?? "";
        const emitted = /^permissions:/m.test(text) ? "v2" : /^permission:/m.test(text) ? "v1" : undefined;
        if (emitted && emitted !== expected) {
          findings.push({
            id: "opencode-version-mismatch",
            severity: "error",
            path: file,
            message: `verify --opencode-version ${expected} does not match the emitted ${emitted} subagent permissions.`,
          });
        }
      }
    }
  }
  return findings;
}

async function readManagedFiles(root: string): Promise<Set<string> | undefined> {
  const files = new Set<string>();
  try {
    const manifestPath = path.join(root, STATE_DIR, "manifest.json");
    if (await pathExists(manifestPath)) {
      const parsed = (await readJsonIfExists(manifestPath)) as RunManifest | undefined;
      for (const file of Object.keys(parsed?.files ?? {})) {
        files.add(file);
      }
    }
    const statePath = path.join(root, STATE_DIR, "state.json");
    if (await pathExists(statePath)) {
      const state = (await readJsonIfExists(statePath)) as { files?: Record<string, string> } | undefined;
      for (const file of Object.keys(state?.files ?? {})) {
        files.add(file);
      }
    }
    return files.size > 0 ? files : undefined;
  } catch {
    return undefined;
  }
}

function detectEmittedVersion(text: string): OpenCodeVersion {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (parsed.permissions !== undefined || parsed.providers !== undefined) {
      return "v2";
    }
    if (parsed.permission !== undefined || parsed.provider !== undefined) {
      return "v1";
    }
    const mcp = parsed.mcp;
    if (mcp && typeof mcp === "object" && !Array.isArray(mcp) && "servers" in mcp) {
      return "v2";
    }
  } catch {
    return "v2";
  }
  return "v2";
}

function validateFile(relative: string, text: string): LintFinding[] {
  try {
    if (relative.endsWith(".json")) {
      JSON.parse(text);
    } else if (relative.endsWith(".toml")) {
      parseToml(text);
    } else if (relative.endsWith(".yaml") || relative.endsWith(".yml")) {
      parseYaml(text);
    }
    return [];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return [
      {
        id: "invalid-generated-file",
        severity: "error",
        path: relative,
        message: `Generated file failed to parse: ${message}`,
      },
    ];
  }
}

function secretLeaks(relative: string, text: string): LintFinding[] {
  const findings: LintFinding[] = [];
  for (const hit of findSecretsInText(relative, text)) {
    findings.push({
      id: "secret-leak",
      severity: "error",
      path: relative,
      message: `Plaintext secret leaked into emitted file: ${hit.redacted}`,
      hint: hit.hint,
    });
  }
  if (/"apiKey"\s*:\s*"(?!\{env:)[^"]+"/i.test(text) && looksLikeSecretValue(text)) {
    findings.push({
      id: "secret-leak",
      severity: "error",
      path: relative,
      message: "Emitted config appears to contain a literal API key.",
    });
  }
  return findings;
}
