// Data-driven case tables for the rigswap conformance suite.
// Each case: { id, title, round, needs?: ['opencode'|'codex'], run(ctx) -> { failures: string[], notes?: string[] } }

export const OC_USER_VARIANTS = {
  none: null,
  v1: { theme: 'keep', permission: {
    bash: { 'curl *': 'deny', 'ls *': 'allow', 'wget *': 'ask' },
    read: { '*.pem': 'deny', '*.md': 'allow' },
    edit: { '*.lock': 'deny', 'docs/**': 'allow' },
    webfetch: 'ask' } },
  v2: { theme: 'keep', providers: {}, permissions: [
    { action: 'shell', resource: 'curl *', effect: 'deny' }, { action: 'shell', resource: 'ls *', effect: 'allow' },
    { action: 'read', resource: '*.pem', effect: 'deny' }, { action: 'read', resource: '*.md', effect: 'allow' },
    { action: 'edit', resource: '*.lock', effect: 'deny' }, { action: 'webfetch', resource: '*', effect: 'ask' } ] },
  mixed: { theme: 'keep',
    permission: { bash: { 'curl *': 'deny', 'ls *': 'allow' }, edit: { '*.lock': 'deny' } },
    permissions: [ { action: 'read', resource: '*.pem', effect: 'deny' }, { action: 'webfetch', resource: '*', effect: 'ask' },
      { action: 'shell', resource: 'nc *', effect: 'deny' }, { action: 'read', resource: '*.md', effect: 'allow' } ] },
};
// Project variants use distinct resources so project and user rules can be told apart.
export const OC_PROJECT_VARIANTS = Object.fromEntries(Object.entries(OC_USER_VARIANTS).map(([k, v]) => [k,
  v && JSON.parse(JSON.stringify(v).replaceAll('curl ', 'ftp ').replaceAll('*.pem', '*.p12').replaceAll('*.lock', '*.bak').replaceAll('nc ', 'telnet ').replaceAll('ls ', 'dir '))]));

export const CODEX_EXISTING = {
  none: {},
  profile: { config: 'default_permissions = "mine"\n\n[permissions.mine]\ndescription = "My profile"\n\n[permissions.mine.filesystem]\n":root" = "read"\n\n[permissions.mine.filesystem.":workspace_roots"]\n"." = "write"\n"private/**" = "deny"\n"/etc/shadow" = "deny"\n' },
  rules: { rules: 'prefix_rule(pattern = ["terraform", "destroy"], decision = "forbidden")\nprefix_rule(pattern = ["kubectl", "delete"], decision = "forbidden")\n' },
  both: {
    config: 'default_permissions = "mine"\n\n[permissions.mine]\ndescription = "My profile"\n\n[permissions.mine.filesystem]\n":root" = "read"\n\n[permissions.mine.filesystem.":workspace_roots"]\n"." = "write"\n"private/**" = "deny"\n"/etc/shadow" = "deny"\n',
    rules: 'prefix_rule(pattern = ["terraform", "destroy"], decision = "forbidden")\nprefix_rule(pattern = ["kubectl", "delete"], decision = "forbidden")\n' },
};

// Path semantics. claude = Claude rule path; expect = label class rigswap should report; codexDeny = paths that must be denied by real codex sandbox; ocDeny/ocAllow = samples for the emitted OpenCode resources.
export const PATH_CASES = [
  { pat: '.env', codex: 'ENFORCED', opencode: 'ENFORCED', codexDenied: ['.env', 'nested/.env'], ocDenied: ['.env', 'nested/.env'] },
  { pat: '**/.env', codex: 'ENFORCED', opencode: 'ENFORCED', codexDenied: ['.env', 'nested/.env'], ocDenied: ['.env', 'nested/.env'] },
  { pat: '/.env', codex: 'ENFORCED', opencode: 'ENFORCED', codexDenied: ['.env'], codexAllowed: ['nested/.env'], ocDenied: ['.env'], ocAllowed: ['nested/.env'] },
  { pat: '//etc/shadow', codex: 'ENFORCED', opencode: 'UNENFORCED' },
  { pat: '~/.ssh/**', codex: 'ENFORCED', opencode: 'UNENFORCED' },
  { pat: 'secrets/**', codex: 'ENFORCED', opencode: 'ENFORCED', codexDenied: ['secrets/key.txt', 'vendor/secrets/key.txt'], ocDenied: ['secrets/key.txt', 'vendor/secrets/key.txt'] },
  { pat: '/src/**', codex: 'ENFORCED', opencode: 'ENFORCED', codexDenied: ['src/s'], ocDenied: ['src/s'] },
  { pat: 'src/*.ts', codex: 'ENFORCED', opencode: 'ENFORCED', codexDenied: ['src/a.ts'], codexAllowed: ['src/deep/a.ts'], ocDenied: ['src/a.ts'] },
  { pat: '*.pem', codex: 'ENFORCED', opencode: 'ENFORCED', codexDenied: ['a.pem', 'src/a.pem'], ocDenied: ['a.pem', 'src/a.pem'] },
  { pat: '../outside/**', codex: 'UNENFORCED', opencode: 'UNENFORCED', notWritten: true },
  { pat: 'secrets/../.env', codex: 'ENFORCED', opencode: 'ENFORCED', codexDenied: ['.env', 'nested/.env'], ocDenied: ['.env'] },
];

// Round 1-6 repros. Implemented in repros.mjs keyed by id.
export const REPROS = [
  { id: 'R1-1', title: 'Codex profile merge keeps the user denies and description', needs: ['codex'] },
  { id: 'R1-2', title: 'OpenCode ./ paths match (V1, V2, subagent files)' },
  { id: 'R1-3', title: 'User-level Codex sandbox_mode is reported; verify --strict exits 3' },
  { id: 'R1-4', title: 'verify after a plain migrate reports enforcement' },
  { id: 'R1-5', title: 'Backticked tool-name rewrites are grammatical' },
  { id: 'R1-6', title: 'Cursor MCP sources are attributed to .cursor/mcp.json' },
  { id: 'R1-7', title: 'Dropped migrated OpenCode allow is reported' },
  { id: 'R2-3', title: 'verify --strict exits 3 when the source changed after migration' },
  { id: 'R2-4', title: 'Codex ../ patterns are UNENFORCED and not written; profile loads', needs: ['codex'] },
  { id: 'R3-1', title: 'OpenCode **/.env also denies the root .env' },
  { id: 'R3-2', title: 'User-settings /path is relative to ~/.claude for Codex (--global, --scope all)', needs: ['codex'] },
  { id: 'R3-3', title: 'Scope all writes user denies to user-level targets' },
  { id: 'R3-4', title: 'Codex ~/.ssh/** is written and enforced', needs: ['codex'] },
  { id: 'R3-5', title: 'Codex /.env is ENFORCED and denies only the root .env', needs: ['codex'] },
  { id: 'R4-1', title: '--scope all writes the user OpenCode config in the requested dialect', needs: ['opencode'] },
  { id: 'R5-1', title: '--scope all converting an existing V2 user config to V1 keeps its denies' },
  { id: 'R5-2', title: '--global keeps existing user-level OpenCode denies' },
  { id: 'R5-3', title: 'Project V2 opencode.json migrated to V1 keeps its denies' },
  { id: 'R5-4', title: 'sync --scope all works when ~/.claude/CLAUDE.md is absent' },
  { id: 'R5-5', title: 'sync --global does not fall back to a project rigswap.yaml' },
  { id: 'R6-1', title: 'V1 output never uses an object for webfetch (OpenCode V1 rejects it)', needs: ['opencode'] },
  { id: 'R6-2', title: 'sync --scope all --opencode-version v2 keeps the project denies' },
  { id: 'R6-3', title: 'sync --global does not write project-level target files' },
  { id: 'SRC-1', title: 'Sources, including ~/.claude/settings.json and CRLF files, are unmodified' },
  { id: 'HOME-1', title: 'Default repo scope writes nothing under HOME' },
  { id: 'RB-1', title: 'Rollback restores project and HOME exactly for default, --global and --scope all' },
  { id: 'IDEM-1', title: 'Repeated migrate and sync are idempotent' },
  { id: 'FQA-1', title: 'V2 to V1 conversion keeps a webfetch deny when a webfetch allow is also present', needs: ['opencode'] },
  { id: 'FQA-2', title: 'Existing V1 webfetch allow is kept and a migrated domain deny is UNENFORCED' },
  { id: 'FQA-3', title: 'rigswap demo finishes with real OpenCode on PATH', needs: ['opencode'] },
];
