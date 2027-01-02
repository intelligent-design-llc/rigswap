# rigswap — CLI Specification & Migration Mapping

**Project:** `rigswap`  
**Status:** v0.8.4  
**Package / binary:** `rigswap` (`npx rigswap`)  
**State directory:** `.rigswap/`

`rigswap` is an open-source migration CLI that moves developers off commercial and open-source agent rigs (Claude Code, OpenAI Codex CLI, Cursor, Windsurf, GitHub Copilot, Cline / Roo Code, Continue.dev, Goose) into portable harnesses (`AGENTS.md`, OpenCode, Aider, Codex / T3 Code, Cursor, Windsurf, Cline, Continue, Goose, Zed, Amp) and plug-and-play model routing (LiteLLM, `llama-swap`, Ollama, vLLM, OpenRouter, Venice).

Not affiliated with or endorsed by Anthropic, OpenAI, Cursor, Windsurf, GitHub/Microsoft, Cline, Continue.dev, or Block/Goose.

This document updates the earlier working-name draft (`offclaude` / `declaude`) to the locked project name `rigswap`.

---

## 1. Positioning and design principles

Developers leaving Claude Code want a portable harness layer that plugs into any model or tool:

- Canonical `AGENTS.md` instructions
- Portable `SKILL.md` skills and slash commands
- Portable MCP server registry
- Model-agnostic routing via LiteLLM, OpenRouter, or local backends
- Emission to OpenCode, Codex / T3 Code, and future harnesses from one IR

Principles:

1. **Zero-friction first run:** `npx rigswap` scans the current repo.
2. **Portable Harness IR first:** parsers write a vendor-neutral `ProjectIR`; emitters never read source-rig files directly.
3. **Non-destructive by default:** never delete or mutate original Claude, Codex, Cursor, Windsurf, or Copilot source files. Existing target files are snapshotted to `.rigswap/backups/<id>/`. When a source is also a selected target, `plan` skips writing back over the active source.
4. **Idempotent and deterministic:** re-running `migrate` produces identical output. Managed Markdown uses `<!-- rigswap:managed -->` markers. `.rigswap/manifest.json` stores content hashes.
5. **Lifecycle:** `scan -> plan -> diff -> migrate -> verify -> rollback`.
6. **Honest fidelity:** every artifact is `exact`, `partial`, or `manual`.
7. **Zero secret leakage:** never expand or write plaintext keys. `${VAR}` becomes `{env:VAR}` (OpenCode), `os.environ/VAR` (LiteLLM), or Codex env maps.

---

## 2. Artifact mapping

| Claude Code source | OpenCode | Codex / T3 Code | LiteLLM / backend | Fidelity |
|---|---|---|---|---|
| `CLAUDE.md` | `AGENTS.md` | `AGENTS.md` | — | Exact |
| `CLAUDE.local.md` | `AGENTS.local.md` plus `opencode.json` `instructions` | local untracked override | — | Partial |
| `~/.claude/CLAUDE.md` | `~/.config/opencode/AGENTS.md` | `~/.codex/AGENTS.md` | — | Exact (`--scope global\|all`) |
| `.claude/rules/*.md` | nested `AGENTS.md` or scoped sections | nested `AGENTS.md` | — | Partial |
| `.claude/commands/*.md` | `.opencode/commands/` | documented workflows | — | Exact / Partial |
| `.claude/skills/*/SKILL.md` | `.opencode/skills/` | `.agents/skills/` | — | Exact core |
| `.claude/agents/*.md` | `.opencode/agents/` | role prompts | tier alias | Partial |
| `.mcp.json` | OpenCode V2 `mcp.servers` or V1 `mcp` map | `.codex/config.toml` `[mcp_servers]` | — | Exact |
| settings permissions | OpenCode `permissions` | approval / sandbox notes | — | Partial |
| settings hooks | `.opencode/plugins/claude-hooks-compat.ts` | manual | — | Command and HTTP PreToolUse/PostToolUse execute; prompt hooks `[PARTIAL]` |
| model / env | `providers.litellm` | `[model_providers.litellm]` | `litellm-config.yaml` | Exact |

MCP transforms:

1. stdio `command` + `args[]` → OpenCode `type: "local"`, `command: [cmd, ...args]`, `env` → `environment`
2. HTTP/SSE/streamable-http → OpenCode `type: "remote"`, `url`, `headers`; Cursor and Windsurf keep `url` / `serverUrl`
3. `${VAR}` → `{env:VAR}` in OpenCode, `${env:VAR}` in Cursor/Windsurf; Codex uses `env_vars` / `env_http_headers`
4. Project `~/.claude.json` MCP entries override `.mcp.json`, which override global `~/.claude.json`

---

## 3. Model tiers

| Claude tier | Logical tier | Local default |
|---|---|---|
| haiku / `claude-haiku-*` / `o4-mini` / `gpt-5-mini` / `codex-mini` | `local-fast` | 7B–14B instruct |
| sonnet / `claude-sonnet-*` / `gpt-4o` / `gpt-4.1` | `local-coder` | 27B–32B coder |
| opus / `claude-opus-*` / `o3` / `gpt-5*` / `codex-*` | `local-reasoning` | 30B–70B or coder fallback |

`litellm-config.yaml` publishes those logical names and aliases the Claude IDs through `router_settings.model_group_alias`. API keys are always `os.environ/<VAR>`.

Backends: `llama-swap` (`:8081/v1`), Ollama (`:11434/v1`), vLLM (`:8000/v1`), OpenRouter, Venice, or `--backend custom --endpoint <url>`.

---

## 4. CLI

| Command | Mutates disk? |
|---|---|
| `rigswap` / `rigswap scan [path]` | No |
| `rigswap plan [path]` | No |
| `rigswap diff [path]` | No |
| `rigswap migrate [path]` | Yes, additive + backup |
| `rigswap verify [path]` | No |
| `rigswap rollback [backup-id]` | Yes, restore and prune the used snapshot |
| `rigswap init [path]` | Yes, writes `rigswap.yaml` |
| `rigswap sync [path]` | Yes, regenerates targets from `rigswap.yaml` |
| `rigswap drift [path]` | No |
| `rigswap doctor [path]` | Only with `--apply` |
| `rigswap wizard` / `rigswap demo` | Wizard yes after confirm; demo writes a sandbox copy |
| `rigswap schema` | No, unless `--out` |
| `rigswap inspect [path]` | No |
| `rigswap pull [path]` | Yes, updates `rigswap.yaml` |
| `rigswap watch [path]` | Yes, syncs on change |
| `rigswap worktree sync [path]` | Yes, syncs each git worktree |

Flags: `--scope repo\|global\|all`, `--global`, `--home`, `--from auto\|all\|claude\|codex\|cursor\|windsurf\|copilot\|cline\|continue\|goose` or CSV, `--target` / `--targets <csv>`, `--backend`, `--preset`, `--endpoint`, `--opencode-version auto\|v1\|v2`, `--json`, `--dry-run`, `--yes`, `--strict`, `--rewrite-tools`. `--help` and `--version` exit `0`.

Presets: `portable-all` (default), `open-source`, `open-source-all`, `opencode-litellm`, `codex-local`, `cursor`, `aider`, `windsurf`, `cline`, `continue`, `goose`.

Exit codes: `0` OK, `1` runtime/parse/verify error or `scan` `[error]`-level lint findings (such as plaintext secrets), `2` invalid CLI usage, `3` `--strict` warnings.

---

## 5. Architecture

```text
src/
  cli.ts
  ir via types.ts
  parsers/{claude,codex,cursor,windsurf,copilot,cline,continue,goose,detect,merge}.ts
  lint.ts
  mappers.ts
  emitters/{agents-md,opencode,codex,litellm,cursor,aider,windsurf,cline,continue,goose,zed,amp}.ts
  engine/{scan,plan,diff,migrate,verify,rollback,init,sync,drift,doctor,inspect,pull,watch,worktree}.ts
```

Stack: TypeScript, Node 22+, ESM, strict mode.

v0.4 adds multi-source parsers (`--from`), an `open-source` preset, Codex/Cursor/Windsurf/Copilot ingestion into the neutral IR, and source-overwrite guards.

v0.5 adds canonical `rigswap.yaml`, `init` / `sync` / `drift`, `doctor --live`, an interactive wizard, Cline / Continue / Goose adapters, and `rigswap demo`.

v0.6 adds JSON Schema validation, `extends:`, two-way `pull`, user-level `--global` rigs, `inspect`, a GitHub Action, pre-commit hooks, and a 3-OS CI matrix.

v0.7 adds remote `extends:` packs (`github:`, `npm:`, `https://`), `rigswap watch`, Zed and Amp targets, git worktree sync, global Codex file emission, `rollback --all`, and distinct default model aliases.

v0.7.1 hardens path containment for generated files and `extends:` reads, caps remote pack downloads, supports sha256 pins, and warns when remote packs introduce executable commands or permissive rules.

v0.8.0 adds harness-specific tool-name lint, opt-in `--rewrite-tools`, and `CLAUDE.md` / `AGENTS.md` coexistence warnings.

v0.8.1 skips writes when a target resolves to a source through a symlink, hard link, or case-insensitive path; naturalizes tool-name rewrites; prints migrate dry-run diffs; groups verify findings; and documents commands in `AGENTS.md`.

v0.8.2 makes migrate report skipped linked sources, polishes tool-name rewrites, emits Codex `.agents/skills`, checks generated skill Markdown in verify, reports the 1 MB extends cap after chunked aborts, returns exit `0` for `--help` / `--version`, and writes `--global` / `--scope global|all` migrate output under the home directory instead of a literal `~/` folder.

v0.8.4 maps Claude `:*` Bash rules to Codex prefix rules that match real commands, merges existing OpenCode and Codex config including unmanaged keys, copies binary skill assets byte-for-byte, refuses migrate/init on malformed source config, and keeps refused rollback from changing files.

---

## 6. Lint

- malformed YAML frontmatter, JSON, TOML, or MDC
- source conflicts when multiple commercial rigs are present
- Claude `@path` imports (scan and plan warn that they are Claude-specific and should be reviewed or inlined)
- machine-local `.claude/settings.local.json` (inventoried, not merged into shared `opencode.json`)
- `paths` vs `globs`
- instruction files > 128 KB
- non-portable hooks
- Claude features that cannot be losslessly converted (plugins/marketplaces, output styles, `settings.env`, `defaultMode`, MCP `cwd`/`oauth`, command `allowed-tools` / `argument-hint`, agent `mcpServers`)
- plaintext secrets (redacted in output)
- harness-specific tool names (`AskUserQuestion`, `TodoWrite`, `Task`/`Skill` in tool contexts, Cursor `codebase_search`, Codex `apply_patch`, …) with file, line, tool, and target harness
- `CLAUDE.md` / `AGENTS.md` and similar instruction-file coexistence in the root or nested directories (warn only)

`--rewrite-tools` rewrites planned target Markdown when a catalog mapping is safe. It never edits source files.
