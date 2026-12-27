# rigswap

Migrate a Claude Code setup into portable, vendor-neutral harnesses.

`rigswap` reads `CLAUDE.md`, `.claude/`, and `.mcp.json`, builds a portable intermediate representation, and writes configs for `AGENTS.md`, OpenCode, Codex / T3 Code, Cursor, Aider, Windsurf, and LiteLLM-backed model routing (`llama-swap`, Ollama, vLLM, OpenRouter, Venice).

Not affiliated with or endorsed by Anthropic.

## Quickstart

```bash
npx rigswap
```

That scans the current repo. Preview and apply with:

```bash
npx rigswap plan
npx rigswap migrate --yes
npx rigswap verify
```

Rollback from the timestamped snapshot in `.rigswap/backups/`:

```bash
npx rigswap rollback --yes
```

## Commands

| Command | What it does |
|---|---|
| `rigswap scan [path]` | Read-only inventory, lint findings, compatibility score. `--json`, `--scope repo\|global\|all`. Exits `1` when `[error]`-level findings (such as plaintext secrets) are present. |
| `rigswap plan [path]` | Deterministic file plan and unified diff. `--target` / `--targets`, `--backend`, `--preset`, `--opencode-version`, `--json` |
| `rigswap diff [path]` | Unified diff of planned changes. `--opencode-version` |
| `rigswap migrate [path]` | Writes generated files after snapshotting existing targets. `--dry-run`, `--yes`, `--target` / `--targets`, `--backend`, `--preset`, `--scope`, `--opencode-version` |
| `rigswap verify [path]` | Parses generated JSON / YAML / TOML / frontmatter, checks that emitted files contain no plaintext secrets, validates Cursor / Aider / Windsurf MCP configs, and optionally runs `opencode debug config` / `opencode2 debug config` when a matching binary is on PATH |
| `rigswap rollback [backup-id]` | Restores files from `.rigswap/backups/` and prunes the used snapshot. `--yes` / `-y`, `--path` |

`migrate` is non-destructive toward Claude sources: `CLAUDE.md`, `.claude/`, and `.mcp.json` stay in place. Re-running `migrate` is idempotent.

## Artifact mapping

| Claude Code source | Portable / target output | Fidelity |
|---|---|---|
| `CLAUDE.md` | `AGENTS.md`; Cursor `.cursor/rules/project.mdc`; Aider `CONVENTIONS.md`; Windsurf `.windsurf/rules/project.md` | Exact |
| `CLAUDE.local.md` | `AGENTS.local.md` (gitignored) and listed in `opencode.json` `instructions` | Partial |
| `.claude/rules/*.md` | Root or nested `AGENTS.md`; Cursor `.mdc` rules; Windsurf `.windsurf/rules/*.md` | Partial |
| `.claude/commands/*.md` | `.opencode/commands/*.md`; Cursor `.cursor/commands/*.md`; Windsurf `.windsurf/workflows/*.md` | Exact on OpenCode, partial elsewhere |
| `.claude/skills/*/SKILL.md` | `.opencode/skills/*/SKILL.md` | Exact core, partial for Claude-only fields |
| `.claude/agents/*.md` | `.opencode/agents/*.md` | Partial |
| `.mcp.json` / project `~/.claude.json` | OpenCode, Codex, Cursor `.cursor/mcp.json`, Windsurf `.windsurf/mcp_config.json` | Exact with env rewrite |
| `.claude/settings.json` permissions | OpenCode V2 `permissions` or V1 `permission` | Partial, safer defaults |
| `.claude/settings.json` hooks | `.opencode/plugins/claude-hooks-compat.ts` | Command and HTTP PreToolUse/PostToolUse execute; prompt hooks and some lifecycle events `[PARTIAL]` |
| `opus` / `sonnet` / `haiku` | LiteLLM aliases `local-reasoning` / `local-coder` / `local-fast` | Exact via proxy |

## Targets and backends

Presets:

- `portable-all` (default): `AGENTS.md` + OpenCode + Codex + LiteLLM
- `opencode-litellm`: `AGENTS.md` + OpenCode + LiteLLM
- `codex-local`: `AGENTS.md` + Codex + LiteLLM
- `cursor`: `AGENTS.md` + Cursor rules, commands, and MCP
- `aider`: `AGENTS.md` + `CONVENTIONS.md` + `.aider.conf.yml`
- `windsurf`: `AGENTS.md` + Windsurf rules, workflows, and MCP

`--target` / `--targets` accepts a CSV of `agents-md`, `opencode`, `codex`, `litellm`, `cursor`, `aider`, `windsurf`.

`--opencode-version <auto|v1|v2>` selects the OpenCode config dialect (default `auto`). Auto uses `opencode2` or OpenCode 2.x when present, OpenCode 1.x when that is the only install, and V2 plus a one-line V1 note when neither binary is on PATH.

`--backend` selects the LiteLLM upstream:

- `llama-swap` → `http://127.0.0.1:8081/v1`
- `ollama` → `http://127.0.0.1:11434/v1`
- `vllm` → `http://127.0.0.1:8000/v1`
- `openrouter` → `https://openrouter.ai/api/v1`
- `venice` → `https://api.venice.ai/api/v1`
- `custom` → `--endpoint <url>`

Generated configs reference environment variables only (`{env:VAR}`, `${env:VAR}`, `os.environ/VAR`, Codex `env_key` / `env_vars`). Plaintext keys found in source configs are redacted in CLI output and rewritten to env placeholders.

## MCP transports

`stdio`, `http`, `sse`, and `streamable-http` servers are parsed from `.mcp.json` and project-scoped `~/.claude.json`. Project workspace entries override `.mcp.json`, which overrides global `~/.claude.json` servers. Custom headers, `${VAR}` URL/header placeholders, `cwd`, and OAuth client fields are rewritten to env placeholders. `scan` / `plan` lint plaintext secrets in headers, URLs, and args, and `verify` parses every emitted MCP config.

## Claude hooks

The OpenCode compatibility plugin keeps V1 default-export-only and V2 `setup()` plugin shapes. Command hooks still receive `CLAUDE_TOOL_INPUT`, `CLAUDE_TOOL_NAME`, `CLAUDE_FILE_PATH`, and stdin JSON; exit code 2 blocks. HTTP hooks POST the event JSON, substitute allowed env vars into headers, and block on HTTP 4xx/5xx or an explicit deny payload. Prompt hooks are serialized with `[PARTIAL]` guidance because the target runtime has no LLM callback. `SessionStart`, `UserPromptSubmit`, `Stop`, `SubagentStop`, and `Notification` map onto OpenCode lifecycle hooks when the runtime exposes them; anything else is reported in `scan` / `plan`.

## Pre-flight lint

`scan` reports:

- invalid YAML frontmatter in skills, agents, commands, and rules
- `globs:` vs `paths:` rule mismatches
- instruction files larger than 128 KB
- Windsurf rules larger than 12,000 characters
- Claude hooks that need a JS/TS plugin, including `[PARTIAL]` prompt hooks
- Claude `@path` imports that should be reviewed or inlined
- plaintext secrets and tokens in instructions, MCP headers, URLs, and args

## Publishing

Tagged releases (`v*.*.*`) publish to npm from `.github/workflows/publish.yml` with GitHub Actions OIDC Trusted Publishing. The workflow requests `id-token: write`, runs `npm ci`, `npm run build`, and `npm test`, then `npm publish --provenance --access public`. No long-lived `NPM_TOKEN` is required.

One-time npm setup:

1. Open the `rigswap` package on npmjs.com → Settings → Trusted publishing.
2. Add a GitHub Actions publisher for `intelligent-design-llc/rigswap` and workflow file `publish.yml`.
3. Allow `npm publish` for that publisher.
4. Push a `vX.Y.Z` tag after the trusted publisher is saved.

`workflow_dispatch` runs the same build and test steps, then `npm publish --dry-run --provenance --access public`.

## State

Runtime state lives in `.rigswap/` (gitignored): `manifest.json` plus `backups/<id>/`.

## Spec

See [docs/SPEC.md](docs/SPEC.md).

## License

MIT
