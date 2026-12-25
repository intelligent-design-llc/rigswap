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
| `rigswap plan [path]` | Deterministic file plan and unified diff. `--target`, `--backend`, `--preset`, `--json` |
| `rigswap diff [path]` | Unified diff of planned changes |
| `rigswap migrate [path]` | Writes generated files after snapshotting existing targets. `--dry-run`, `--yes`, `--target`, `--backend`, `--preset`, `--scope` |
| `rigswap verify [path]` | Parses generated JSON / YAML / TOML / frontmatter and checks that emitted files contain no plaintext secrets |
| `rigswap rollback [backup-id]` | Restores files from `.rigswap/backups/` and prunes the used snapshot. `--yes` / `-y`, `--path` |

`migrate` is non-destructive toward Claude sources: `CLAUDE.md`, `.claude/`, and `.mcp.json` stay in place. Re-running `migrate` is idempotent.

## Artifact mapping

| Claude Code source | Portable / target output | Fidelity |
|---|---|---|
| `CLAUDE.md` | `AGENTS.md` | Exact |
| `CLAUDE.local.md` | `AGENTS.local.md` (gitignored) | Partial |
| `.claude/rules/*.md` | Root or nested `AGENTS.md` | Partial |
| `.claude/commands/*.md` | `.opencode/commands/*.md` | Exact on OpenCode |
| `.claude/skills/*/SKILL.md` | `.opencode/skills/*/SKILL.md` | Exact core, partial for Claude-only fields |
| `.claude/agents/*.md` | `.opencode/agents/*.md` | Partial |
| `.mcp.json` | `opencode.json` MCP servers, `.codex/config.toml` | Exact with env rewrite |
| `.claude/settings.json` permissions | OpenCode `permissions` | Partial, safer defaults |
| `.claude/settings.json` hooks | `.opencode/plugins/claude-hooks-compat.ts` | Manual / warn |
| `opus` / `sonnet` / `haiku` | LiteLLM aliases `local-reasoning` / `local-coder` / `local-fast` | Exact via proxy |

## Targets and backends

Presets:

- `portable-all` (default): `AGENTS.md` + OpenCode + Codex + LiteLLM
- `opencode-litellm`: `AGENTS.md` + OpenCode + LiteLLM
- `codex-local`: `AGENTS.md` + Codex + LiteLLM

`--target` accepts a CSV of `agents-md`, `opencode`, `codex`, `litellm`.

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
