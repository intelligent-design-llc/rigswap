# rigswap

Unify commercial and open-source agent rigs into a portable harness with local model routing.

`rigswap` reads Claude Code, OpenAI Codex CLI, Cursor, Windsurf, GitHub Copilot, Cline / Roo Code, Continue.dev, and Goose setups, builds a canonical `rigswap.yaml` harness, and writes configs for `AGENTS.md`, OpenCode, Aider, LiteLLM-backed local/open model routing (`llama-swap`, Ollama, vLLM, LiteLLM, OpenRouter, Venice), plus Codex, Cursor, Windsurf, Cline, Continue, Goose, Zed, and Amp adapters.

Not affiliated with or endorsed by Anthropic, OpenAI, Cursor, Windsurf, GitHub/Microsoft, Cline, Continue.dev, or Block/Goose.

## Quickstart

![rigswap v0.9.0 demo](docs/rigswap-demo.gif)

```bash
npx rigswap demo
```

That copies a bundled multi-rig sandbox into a temp directory and runs `scan -> init -> sync -> drift -> verify`. In an interactive terminal, `npx rigswap` starts the wizard. In CI or other non-TTY shells, `npx rigswap` prints help.

Canonical harness workflow:

```bash
npx rigswap scan
npx rigswap init --yes --preset open-source
npx rigswap sync --yes
npx rigswap drift
npx rigswap verify
```

One-shot migration is still supported:

```bash
npx rigswap plan --preset open-source
npx rigswap migrate --preset open-source --yes
npx rigswap verify
```

Rollback from the timestamped snapshot in `.rigswap/backups/`:

```bash
npx rigswap rollback --yes
npx rigswap rollback --all --yes
```

## Commands

| Command | What it does |
|---|---|
| `rigswap scan [path]` | Read-only inventory, lint findings, compatibility score. `--json`, `--scope repo\|global\|all`, `--from auto\|all\|claude\|codex\|cursor\|windsurf\|copilot\|cline\|continue\|goose` or a CSV, `--target` / `--targets` to lint tool names against specific harnesses. Exits `1` when `[error]`-level findings (such as plaintext secrets) are present. |
| `rigswap plan [path]` | Deterministic file plan and unified diff. `--from`, `--target` / `--targets`, `--backend`, `--preset`, `--opencode-version`, `--rewrite-tools`, `--scope`, `--global`, `--home`, `--strict`, `--json` |
| `rigswap diff [path]` | Unified diff of planned changes. `--from`, `--opencode-version`, `--rewrite-tools`, `--scope`, `--global`, `--home`, `--json` |
| `rigswap migrate [path]` | Writes generated files after snapshotting existing targets. `--dry-run`, `--yes`, `--from`, `--target` / `--targets`, `--backend`, `--preset`, `--scope`, `--global`, `--home`, `--opencode-version`, `--rewrite-tools`, `--strict`, `--json` |
| `rigswap verify [path]` | Parses generated JSON / YAML / TOML / frontmatter, checks emitted files for plaintext secrets and leftover harness tool names (including OpenCode and Codex skills/commands), validates Cursor / Aider / Windsurf MCP configs, recomputes permission enforcement from current sources and target files, and optionally runs `opencode debug config` / `opencode2 debug config` when a matching binary is on PATH. `--json`, `--scope`, `--global`, `--home`, `--strict`, `--opencode-version` |
| `rigswap rollback [backup-id]` | Restores files from `.rigswap/backups/` and prunes the used snapshot. Refuses if generated files were edited after migration unless `--force` is passed. `--yes` / `-y` are accepted, `--path`, `--global`, `--home`, `--all`, `--remove-manifest`, `--json` |
| `rigswap init [path]` | Scan existing rigs (`--from auto` by default) and write canonical `rigswap.yaml`. `--yes`, `--force`, `--backend`, `--preset`, `--target` / `--targets`, `--global`, `--home`, `--json` |
| `rigswap sync [path]` | Regenerate enabled targets from `rigswap.yaml`, snapshot overwritten files, and record SHA-256 checksums in `.rigswap/state.json`. `--dry-run` / `--plan`, `--yes`, `--worktrees`, `--rewrite-tools`, `--opencode-version`, `--scope`, `--global`, `--home`, `--strict`, `--json`. `--global` writes only user-level targets and requires `~/.rigswap/rigswap.yaml`. |
| `rigswap drift [path]` | Compare managed files with `.rigswap/state.json` and `rigswap.yaml`. Reports `in-sync`, `modified`, `missing`, or `stale`. `--json`, `--global`, `--home`. Exits `1` on drift. |
| `rigswap doctor [path]` | Report harness CLIs on PATH and env-var names referenced by the manifest (set vs missing). `--live` probes `/v1/models` with Ollama `/api/tags` fallback. `--backend`, `--endpoint`, `--timeout`, `--apply`, `--json` |
| `rigswap wizard [path]` | Interactive TTY flow: detect sources, choose preset/backend, optional live probe, preview, write `rigswap.yaml`, and sync |
| `rigswap demo` | Copy `examples/multi-rig-sandbox/` into a temp dir (or `--dir`) and run the canonical walkthrough |
| `rigswap schema` | Print the JSON Schema for `rigswap.yaml`. `--out <path>` writes it locally |
| `rigswap inspect [path]` | Show the resolved harness after `extends:` merging. `--offline`, `--json`. `plan --resolved` is an alias |
| `rigswap pull [path]` | Merge edits from generated target files back into `rigswap.yaml`. `--from`, `--dry-run`, `--yes`, `--global`, `--home`, `--json` |
| `rigswap watch [path]` | Watch `rigswap.yaml` and local `extends:` files, then sync on change. `--pull` also watches managed `AGENTS.md`. `--once`, `--debounce`, `--yes`, `--global`, `--home` |
| `rigswap worktree sync [path]` | Discover git worktrees and sync the canonical harness into each one. `--worktree`, `--yes`, `--dry-run`, `--home`, `--json` |

`migrate` and `sync` are non-destructive toward source rigs: original Claude, Codex, Cursor, Windsurf, Copilot, Cline, Continue, and Goose files stay in place. When a source is also a target (for example `--from codex` with `portable-all`), `plan` skips writing back over the active source files. Re-running `migrate` or `sync` is idempotent.

## Canonical harness (`rigswap.yaml`)

`rigswap.yaml` is the human-readable source of truth after `init`. It stores instructions, rules, skills, commands, subagents, MCP servers, hooks, model role aliases (`local-reasoning`, `local-coder`, `local-fast`), backend config, and enabled targets. MCP and backend secrets appear only as environment-variable references such as `${GITHUB_TOKEN}`. Edit the manifest, then run `rigswap sync --yes`.

`init` writes a `# yaml-language-server: $schema=...` comment so editors can autocomplete against [`schemas/rigswap.schema.json`](schemas/rigswap.schema.json). `verify` and `sync` validate the manifest structure.

## extends

`rigswap.yaml` can inherit one or more parent rigs:

```yaml
extends:
  - ./base-rig.yaml
  - github:acme/shared-rig@v1:rigs/team.yaml
  - github:acme/shared-rig/rigs/team.yaml
  - npm:@acme/shared-rig
  - https://example.com/org/rigswap.yaml
```

Parents are applied in order. The local file wins on conflicting keys. Remote parents are cached in `.rigswap/cache/`, time out quickly, and can be resolved offline after the first fetch. `npm:` packs resolve from local `node_modules` first. Insecure `http://` URLs are rejected unless the host is localhost. Cycles and excessive depth fail loudly. Inherited packs are schema-validated, plaintext secrets are linted, and dropping an inherited deny rule emits a warning.

## pull

If someone edits `AGENTS.md`, `opencode.json`, `.cursor/rules/`, `.clinerules/`, `.roo/`, `.continue/`, or `.goose/` by hand, run:

```bash
npx rigswap pull --dry-run
npx rigswap pull --yes
```

`pull` snapshots `rigswap.yaml` first, reports conflicts when both the manifest and a target changed, and refreshes `.rigswap/state.json`.

## Global machine rigs

```bash
npx rigswap scan --global
npx rigswap init --global --yes
npx rigswap sync --global --yes
npx rigswap migrate --global --yes
```

`--global` or `--scope user` stores the harness in `~/.rigswap/` and reads/writes user-level configs such as `~/.claude/`, `~/.codex/config.toml`, `~/.codex/AGENTS.md`, `~/.config/opencode/`, `~/.config/goose/`, and `~/.continue/`. Override the home directory with `--home <dir>` or `RIGSWAP_HOME`. `--global` never writes project files. `sync --global` requires a user-level `rigswap.yaml` from `init --global`.

## Permission enforcement

`plan`, `migrate`, `sync`, and `verify` classify each Claude permission rule per target as `ENFORCED`, `PARTIAL`, or `UNENFORCED`. A deny is `ENFORCED` only when the target matcher covers the Claude rule and the matching entry is present in the current target file. `--strict` still writes files and only sets the exit code: it exits `3` when any deny is not `ENFORCED`. `--json` includes the same summary.

OpenCode V1 `webfetch` accepts only a single action. If any webfetch deny is present and V1 cannot express per-URL rules, rigswap writes `"webfetch": "deny"` and labels a domain-specific deny `PARTIAL`. Per-URL webfetch allows dropped by that fail-safe deny are named in a warning. An existing global `"webfetch": "allow"` is kept; the domain deny is then labeled `UNENFORCED` because V1 cannot express it.

## CI

Use the composite GitHub Action:

```yaml
- uses: intelligent-design-llc/rigswap@v0.9.0
  with:
    working-directory: .
    verify: "true"
```

Or the pre-commit hooks `rigswap-drift` and `rigswap-verify` from `.pre-commit-hooks.yaml`.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the adapter authoring guide.

## Sources

`--from auto` (default) detects every supported source in the project, and user-scope files when `--scope all` is used. `--from` also accepts `cline`, `continue`, and `goose`. Detected sources are listed in `scan` output and merged into one IR. Duplicate or conflicting artifacts become lint warnings.

| Source | Parsed artifacts |
|---|---|
| Claude Code | `CLAUDE.md`, `.claude/`, `.mcp.json`, `~/.claude.json` |
| Codex CLI | `.codex/config.toml`, `AGENTS.md` / `AGENTS.override.md`, `.codex/skills/`, `.agents/skills/` |
| Cursor | `.cursor/rules/*.mdc`, `.cursorrules`, `.cursor/mcp.json`, `.cursor/commands/`, `.cursor/skills/` |
| Windsurf | `.windsurf/rules/*.md`, `.windsurfrules`, `.windsurf/workflows/`, `.windsurf/mcp_config.json` |
| GitHub Copilot | `.github/copilot-instructions.md`, `.github/instructions/*.instructions.md`, `.github/prompts/*.prompt.md`, `.vscode/mcp.json` |
| Cline / Roo Code | `.clinerules/`, `.cline/rules/`, `.roo/rules/`, `.roo/mcp.json` |
| Continue.dev | `.continue/rules/`, `.continue/config.yaml` |
| Goose | `.goosehints`, `.goose/config.yaml` |

A Claude-only repo keeps the v0.3 Claude parser path, so existing Claude migrations stay unchanged.

## Artifact mapping

| Source artifact | Portable / target output | Fidelity |
|---|---|---|
| Claude `CLAUDE.md`, Codex/Copilot instructions, Cursor/Windsurf always-on rules | `AGENTS.md`; Aider `CONVENTIONS.md` | Exact / partial |
| Path-scoped rules (`paths`, `globs`, Copilot `applyTo`) | Root or nested `AGENTS.md` | Partial |
| Commands, Cursor commands, Windsurf workflows, Copilot prompts | `.opencode/commands/*.md` | Exact on OpenCode, partial elsewhere |
| Skills (`SKILL.md` + scripts/references) | `.opencode/skills/*/SKILL.md`; Codex `.agents/skills/*/SKILL.md` | Exact core |
| MCP configs from any source | OpenCode MCP; LiteLLM does not store MCP secrets | Exact with env rewrite |
| Claude / Codex / GPT model IDs | LiteLLM aliases `local-reasoning` / `local-coder` / `local-fast` | Exact via proxy |

## Targets and backends

Presets:

- `portable-all` (default): `AGENTS.md` + OpenCode + Codex + LiteLLM
- `open-source`: `AGENTS.md` + OpenCode + LiteLLM + Aider
- `open-source-all`: `open-source` plus Cline / Roo Code, Continue.dev, and Goose
- `opencode-litellm`: `AGENTS.md` + OpenCode + LiteLLM
- `codex-local`: `AGENTS.md` + Codex + LiteLLM
- `cursor`: `AGENTS.md` + Cursor rules, commands, and MCP
- `aider`: `AGENTS.md` + `CONVENTIONS.md` + `.aider.conf.yml`
- `windsurf`: `AGENTS.md` + Windsurf rules, workflows, and MCP
- `cline` / `continue` / `goose`: `AGENTS.md` plus that adapter
- `zed`: `.rules` plus `.zed/settings.json` `context_servers`
- `amp`: `.amp/settings.json` `amp.mcpServers` plus shared `AGENTS.md`

`--target` / `--targets` accepts a CSV of `agents-md`, `opencode`, `codex`, `litellm`, `cursor`, `aider`, `windsurf`, `cline`, `continue`, `goose`, `zed`, `amp`.

`--opencode-version <auto|v1|v2>` selects the OpenCode config dialect (default `auto`). Auto uses `opencode2` or OpenCode 2.x when present, OpenCode 1.x when that is the only install, and V2 plus a one-line V1 note when neither binary is on PATH.

`--backend` selects the LiteLLM upstream:

- `llama-swap` → `http://127.0.0.1:8081/v1`
- `ollama` → `http://127.0.0.1:11434/v1`
- `vllm` → `http://127.0.0.1:8000/v1`
- `litellm` → `http://127.0.0.1:4000/v1`
- `openrouter` → `https://openrouter.ai/api/v1`
- `venice` → `https://api.venice.ai/api/v1`
- `custom` → `--endpoint <url>`

Generated configs reference environment variables only (`{env:VAR}`, `${env:VAR}`, `os.environ/VAR`, Codex `env_key` / `env_vars`). Plaintext keys found in source configs are redacted in CLI output and rewritten to env placeholders.

## MCP transports

`stdio`, `http`, `sse`, and `streamable-http` servers are parsed from every supported source MCP file. Codex `http_headers`, `env_http_headers`, and `bearer_token_env_var` are normalized into IR headers. VS Code `${input:...}` placeholders are flagged for manual replacement. `scan` / `plan` lint plaintext secrets in headers, URLs, and args, and `verify` parses every emitted MCP config.

## Claude hooks

The OpenCode compatibility plugin keeps V1 default-export-only and V2 `setup()` plugin shapes. Command hooks still receive `CLAUDE_TOOL_INPUT`, `CLAUDE_TOOL_NAME`, `CLAUDE_FILE_PATH`, and stdin JSON; exit code 2 blocks. HTTP hooks POST the event JSON, substitute allowed env vars into headers, and block on HTTP 4xx/5xx or an explicit deny payload. Prompt hooks are serialized with `[PARTIAL]` guidance because the target runtime has no LLM callback. `SessionStart`, `UserPromptSubmit`, `Stop`, `SubagentStop`, and `Notification` map onto OpenCode lifecycle hooks when the runtime exposes them; anything else is reported in `scan` / `plan`.

## Pre-flight lint

`scan` reports:

- invalid YAML frontmatter in skills, agents, commands, and rules
- malformed JSON or TOML in source MCP / Codex configs
- `globs:` vs `paths:` rule mismatches
- instruction files larger than 128 KB
- Windsurf rules larger than 12,000 characters
- Claude hooks that need a JS/TS plugin, including `[PARTIAL]` prompt hooks
- Claude `@path` imports that should be reviewed or inlined
- source conflicts or duplicate MCP servers when multiple rigs are present
- plaintext secrets and tokens in instructions, MCP headers, URLs, and args
- harness-specific tool names left in skills, commands, and instructions after a rig change (`AskUserQuestion`, `TodoWrite`, `WebFetch`, Cursor `codebase_search`, Codex `apply_patch`, and similar). Findings include file, line, tool name, and target harness. Ordinary English such as `task` or `skill` is ignored; ambiguous names match only in tool-like contexts (`Task` tool, `` `Task` ``, `Task(`).
- `CLAUDE.md` / `AGENTS.md` coexistence, including nested directories and similar pairs such as Copilot or Cursor instruction files. The warning lists which file each harness loads and what may be ignored or duplicated. Source files are never modified.

`--rewrite-tools` is opt-in on `plan`, `diff`, `migrate`, and `sync`. It rewrites only generated target files, only where the catalog has a safe equivalent or neutral phrasing, and only after a dry-run/diff. Source files stay untouched, including when a source is also a selected target. Rollback restores the pre-rewrite snapshot.

## Publishing

Tagged releases (`v*.*.*`) publish to npm from `.github/workflows/publish.yml` with GitHub Actions OIDC Trusted Publishing. The workflow requests `id-token: write`, runs `npm ci`, `npm run build`, and `npm test`, then `npm publish --provenance --access public`. No long-lived `NPM_TOKEN` is required.

One-time npm setup:

1. Open the `rigswap` package on npmjs.com → Settings → Trusted publishing.
2. Add a GitHub Actions publisher for `intelligent-design-llc/rigswap` and workflow file `publish.yml`.
3. Allow `npm publish` for that publisher.
4. Push a `vX.Y.Z` tag after the trusted publisher is saved.

`workflow_dispatch` runs the same build and test steps, then `npm publish --dry-run --provenance --access public`.

## State

Runtime state lives in `.rigswap/` (gitignored): `manifest.json`, `state.json` (sync checksums), plus `backups/<id>/`.

## Spec

See [docs/SPEC.md](docs/SPEC.md).

## License

MIT
