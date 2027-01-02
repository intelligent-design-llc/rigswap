export type Scope = "repo" | "global" | "all";

export type OpenCodeVersion = "v1" | "v2";

export type OpenCodeVersionRequest = "auto" | OpenCodeVersion;

export type SourceId =
  | "claude"
  | "codex"
  | "cursor"
  | "windsurf"
  | "copilot"
  | "cline"
  | "continue"
  | "goose";

export type FromMode = "auto" | "all" | SourceId;

export interface FromSelection {
  requested: string;
  sources: SourceId[] | "auto";
}

export type TargetId =
  | "agents-md"
  | "opencode"
  | "codex"
  | "litellm"
  | "cursor"
  | "aider"
  | "windsurf"
  | "cline"
  | "continue"
  | "goose"
  | "zed"
  | "amp";

export type BackendId =
  | "llama-swap"
  | "ollama"
  | "vllm"
  | "litellm"
  | "openrouter"
  | "venice"
  | "custom";

export type PresetId =
  | "opencode-litellm"
  | "codex-local"
  | "portable-all"
  | "open-source"
  | "open-source-all"
  | "cursor"
  | "aider"
  | "windsurf"
  | "cline"
  | "continue"
  | "goose";

export type Fidelity = "exact" | "partial" | "manual";

export type LintSeverity = "error" | "warning" | "info";

export type ModelTier = "opus" | "sonnet" | "haiku";

export type LogicalTier = "local-fast" | "local-coder" | "local-reasoning" | "frontier-fallback";

export interface LintFinding {
  id: string;
  severity: LintSeverity;
  path: string;
  message: string;
  hint?: string;
  line?: number;
  tool?: string;
  target?: string;
}

export interface SourceRef {
  path: string;
  scope: "repo" | "global";
}

export interface InstructionDoc {
  source: SourceRef;
  relativePath: string;
  content: string;
  bytes: number;
  local: boolean;
}

export interface RuleDoc {
  source: SourceRef;
  name: string;
  body: string;
  paths: string[];
  usedGlobsKey: boolean;
  frontmatterError?: string;
}

export interface SkillDoc {
  source: SourceRef;
  name: string;
  dirName: string;
  description?: string;
  body: string;
  frontmatter: Record<string, unknown>;
  frontmatterError?: string;
  assets: string[];
  disableModelInvocation?: boolean;
  allowedTools?: string;
  hooks?: unknown;
}

export interface CommandDoc {
  source: SourceRef;
  name: string;
  description?: string;
  body: string;
  frontmatter: Record<string, unknown>;
  frontmatterError?: string;
  model?: string;
  agent?: string;
  allowedTools?: string;
  argumentHint?: string;
}

export interface AgentDoc {
  source: SourceRef;
  name: string;
  description?: string;
  body: string;
  tools?: string[];
  model?: string;
  mcpServers?: unknown;
  frontmatter: Record<string, unknown>;
  frontmatterError?: string;
}

export type McpTransport = "stdio" | "http" | "sse" | "streamable-http" | "ws" | "unknown";

export interface McpServer {
  id: string;
  source: SourceRef;
  transport: McpTransport;
  command?: string;
  args: string[];
  env: Record<string, string>;
  url?: string;
  headers: Record<string, string>;
  cwd?: string;
  oauth?: unknown;
  raw: Record<string, unknown>;
  disabled?: boolean;
}

export interface PermissionSet {
  allow: string[];
  ask: string[];
  deny: string[];
  defaultMode?: string;
}

export interface HookHandler {
  type: string;
  command?: string;
  url?: string;
  prompt?: string;
  timeout?: number;
  headers?: Record<string, string>;
  allowedEnvVars?: string[];
  model?: string;
  raw: Record<string, unknown>;
}

export interface HookGroup {
  event: string;
  matcher?: string;
  handlers: HookHandler[];
  source: SourceRef;
}

export interface ModelRef {
  raw: string;
  tier?: ModelTier;
  logicalTier?: LogicalTier;
}

export interface SettingsFileRef {
  path: string;
  scope: "repo" | "global";
  local: boolean;
}

export interface UnconvertedFeature {
  id: string;
  path: string;
  message: string;
  hint?: string;
}

export interface ProjectIR {
  root: string;
  homeDir: string;
  scope: Scope;
  instructions: InstructionDoc[];
  rules: RuleDoc[];
  skills: SkillDoc[];
  commands: CommandDoc[];
  agents: AgentDoc[];
  mcpServers: McpServer[];
  permissions: PermissionSet;
  repoPermissions?: PermissionSet;
  globalPermissions?: PermissionSet;
  hooks: HookGroup[];
  model?: ModelRef;
  env: Record<string, string>;
  artifacts: ArtifactInventoryItem[];
  settingsFiles: SettingsFileRef[];
  unconverted: UnconvertedFeature[];
  sources?: SourceId[];
  protectedPaths?: string[];
  parseFindings?: LintFinding[];
  modelAliases?: Partial<Record<"local-fast" | "local-coder" | "local-reasoning" | "frontier-fallback", string>>;
}

export interface ArtifactInventoryItem {
  path: string;
  kind: string;
  scope: "repo" | "global";
  summary: string;
}

export interface PlannedFile {
  path: string;
  absolutePath: string;
  content: string;
  encoding: "utf8" | "binary";
  fidelity: Fidelity;
  source: string;
  target: TargetId | "state";
  reason: string;
  opencodeVersion?: OpenCodeVersion;
  mode?: number;
}

export interface PlanItem {
  source: string;
  destination: string;
  fidelity: Fidelity;
  notes: string;
}

export interface MigrationPlan {
  root: string;
  preset: PresetId;
  backend: BackendId;
  targets: TargetId[];
  items: PlanItem[];
  files: PlannedFile[];
  findings: LintFinding[];
  score: number;
  opencodeVersion: OpenCodeVersion;
  opencodeVersionNote?: string;
  sources?: SourceId[];
  skippedSourceFiles?: string[];
  enforcement?: Array<{ rule: string; effect?: string; target: string; status: string; note: string; unblocked: string[] }>;
  managed?: { mcpServers: string[]; permissions: unknown[] };
  protectedPaths?: string[];
  homeDir?: string;
}

export interface ScanResult {
  root: string;
  scope: Scope;
  ir: ProjectIR;
  findings: LintFinding[];
  score: number;
  sources: SourceId[];
  from: string;
}

export interface BackupManifest {
  id: string;
  createdAt: string;
  root: string;
  files: BackupFileRecord[];
  createdDirs?: string[];
  homeDir?: string;
}

export interface BackupFileRecord {
  path: string;
  existed: boolean;
  backupPath?: string;
  generatedHash?: string;
}

export interface RunManifest {
  version: string;
  lastBackupId?: string;
  files: Record<string, string>;
  updatedAt: string;
  enforcement?: Array<{ rule: string; effect?: string; target: string; status: string; note: string; unblocked: string[] }>;
  targets?: string[];
}

export interface CliOptions {
  scope: Scope;
  json: boolean;
  target?: string;
  backend: BackendId;
  preset: PresetId;
  endpoint?: string;
  dryRun: boolean;
  yes: boolean;
  strict: boolean;
  from: string;
}
