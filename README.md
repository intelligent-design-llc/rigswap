# rigswap

Migrate a Claude Code setup into portable, vendor-neutral harnesses.

`rigswap` reads `CLAUDE.md`, `.claude/`, and `.mcp.json`, builds a portable intermediate representation, and writes configs for `AGENTS.md`, OpenCode, Codex / T3 Code, and LiteLLM-backed model routing (`llama-swap`, Ollama, vLLM, OpenRouter, Venice).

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
| `rigswap plan [path]` | Deterministic file plan and unified diff. `--target`, `--backend`, `--preset`, `--opencode-version`, `--json` |
| `rigswap diff [path]` | Unified diff of planned changes. `--opencode-version` |
| `rigswap migrate [path]` | Writes generated files after snapshotting existing targets. `--dry-run`, `--yes`, `--target`, `--backend`, `--preset`, `--scope`, `--opencode-version` |
| `rigswap verify [path]` | Parses generated JSON / YAML / TOML / frontmatter, checks that emitted files contain no plaintext secrets, and optionally runs `opencode debug config` / `opencode2 debug config` when a matching binary is on PATH |
| `rigswap rollback [backup-id]` | Restores files from `.rigswap/backups/` and prunes the used snapshot. `--yes` / `-y`, `--path` |

`migrate` is non-destructive toward Claude sources: `CLAUDE.md`, `.claude/`, and `.mcp.json` stay in place. Re-running `migrate` is idempotent.

## Artifact mapping

| Claude Code source | Portable / target output | Fidelity |
|---|---|---|
| `CLAUDE.md` | `AGENTS.md` | Exact |
| `CLAUDE.local.md` | `AGENTS.local.md` (gitignored) and listed in `opencode.json` `instructions` | Partial |
| `.claude/rules/*.md` | Root or nested `AGENTS.md` | Partial |
| `.claude/commands/*.md` | `.opencode/commands/*.md` | Exact on OpenCode |
| `.claude/skills/*/SKILL.md` | `.opencode/skills/*/SKILL.md` | Exact core, partial for Claude-only fields |
| `.claude/agents/*.md` | `.opencode/agents/*.md` | Partial |
| `.mcp.json` | `opencode.json` MCP servers, `.codex/config.toml` | Exact with env rewrite |
| `.claude/settings.json` permissions | OpenCode V2 `permissions` or V1 `permission` | Partial, safer defaults |
| `.claude/settings.json` hooks | `.opencode/plugins/claude-hooks-compat.ts` | Command PreToolUse/PostToolUse execute; other events `[PARTIAL]` |
| `opus` / `sonnet` / `haiku` | LiteLLM aliases `local-reasoning` / `local-coder` / `local-fast` | Exact via proxy |

## Targets and backends

Presets:

- `portable-all` (default): `AGENTS.md` + OpenCode + Codex + LiteLLM
- `opencode-litellm`: `AGENTS.md` + OpenCode + LiteLLM
- `codex-local`: `AGENTS.md` + Codex + LiteLLM

`--target` accepts a CSV of `agents-md`, `opencode`, `codex`, `litellm`.

`--opencode-version <auto|v1|v2>` selects the OpenCode config dialect (default `auto`). Auto uses `opencode2` or OpenCode 2.x when present, OpenCode 1.x when that is the only install, and V2 plus a one-line V1 note when neither binary is on PATH.

`--backend` selects the LiteLLM upstream:

- `llama-swap` → `http://127.0.0.1:8081/v1`
- `ollama` → `http://127.0.0.1:11434/v1`
- `vllm` → `http://127.0.0.1:8000/v1`
- `openrouter` → `https://openrouter.ai/api/v1`
- `venice` → `https://api.venice.ai/api/v1`
- `custom` → `--endpoint <url>`

Generated configs reference environment variables only (`{env:VAR}`, `os.environ/VAR`, Codex `env_key` / `env_vars`). Plaintext keys found in source configs are redacted in CLI output and rewritten to env placeholders.

## Pre-flight lint

`scan` reports:

- invalid YAML frontmatter in skills, agents, commands, and rules
- `globs:` vs `paths:` rule mismatches
- instruction files larger than 128 KB
- Claude hooks that need a JS/TS plugin
- Claude `@path` imports that should be reviewed or inlined
- plaintext secrets and tokens

## State

Runtime state lives in `.rigswap/` (gitignored): `manifest.json` plus `backups/<id>/`.

## Spec

See [docs/SPEC.md](docs/SPEC.md).

## License

MIT
