# Changelog

## 0.9.0

- Classify each permission rule per target as ENFORCED, PARTIAL, or UNENFORCED. Print that summary during migrate, sync, plan, and verify, include it in `--json`, and exit 3 from `--strict` when any deny is not ENFORCED. `--strict` still writes files and only sets the exit code.
- Keep existing OpenCode deny rules across dialect conversion, order denies after allows, and update previously generated MCP servers and permissions on sync. V1 webfetch is a single action, so a per-URL allow can be dropped with a warning when a deny must be preserved; an explicit global webfetch allow is kept.
- Carry the OpenCode dialect as an explicit field on every planned OpenCode file so `--scope all --opencode-version v1` writes V1 project, user-level, and subagent configs.
- Merge existing OpenCode user, project, and subagent permission files before rewriting them, including `--global` writes to `~/.config/opencode/opencode.json`.
- Never emit an OpenCode V1 `webfetch` object. If any webfetch deny is present, V1 writes `"webfetch": "deny"` unless an explicit global webfetch allow is already set. Domain-specific denies are labeled PARTIAL when broadened, or UNENFORCED when a global allow is kept.
- Run OpenCode validation with plugins disabled and a hard timeout that escalates to SIGKILL, and report a timeout as a warning so `rigswap demo` cannot hang.
- Make `plan` in an empty directory suggest `rigswap demo`.
- Preserve project and user scoped permission sets when Claude and Codex sources are merged, so `sync --scope all` keeps project denies.
- Require `verify` to find the matching deny in the current target file before labeling a rule ENFORCED.
- Restrict `--global` to user-level targets. `sync --global` no longer falls back to a project `rigswap.yaml`.
- Deep-merge Codex filesystem profiles so existing user denies and profile descriptions stay in place, emit OpenCode path rules as worktree-relative paths, and report user-level Codex sandbox conflicts.
- Apply Claude gitignore-style path semantics, map `/path` as settings-root-relative and `//path` as absolute, write `Read(**/.env)` so the root `.env` is denied, and reject Codex `..` patterns.
- Write `--scope all` user-scope denies to user-level OpenCode and Codex configs, including when `~/.claude/CLAUDE.md` is absent.
- Make `verify` report permission enforcement after a plain migrate, pin OpenCode debug config to the file under test, and isolate that check from leftover user-level configs.
- Keep backticked tool-name rewrites grammatical, attribute Cursor MCP sources to `.cursor/mcp.json`, and report a migrated OpenCode allow dropped by an existing deny.
- Add a black-box conformance suite under `tests/conformance/` and a CI job that runs it against packed rigswap plus OpenCode 1.19.6 and Codex 0.180.0.
- Isolate test HOME and PATH so OpenCode version detection does not depend on the host machine.

## 0.8.4

- Map Claude `Bash(...:*)` deny and ask rules to Codex execpolicy prefixes that match real commands, and name rules Codex cannot enforce.
- Merge existing OpenCode permissions, MCP servers, and Codex `config.toml` keys instead of replacing them, and normalize mixed V1/V2 OpenCode keys to the detected version.
- Copy binary skill assets as bytes on migrate and sync, and keep BOM/LF normalization for text only.
- Refuse `migrate` and `init` when source JSON or TOML is malformed, and refuse to overwrite malformed existing target config.
- Make refused `rollback --all` leave files unchanged, and refuse to overwrite generated files edited after the last write unless `--force` is passed.
- Carry Codex subagents and exec rules, Cursor `.cursor/cli.json` permissions, and disabled MCP servers into targets or report them.
- Write `--scope all` global deny rules to user-level Codex and OpenCode files.
- Keep pull from duplicating generated Permissions and Subagents sections, skip lint noise on generated permission metadata, and fix remaining rewrite phrasing.
- Report missing project directories clearly and attribute generated files to the actual source harness.

## 0.8.3

- Map Claude deny/ask/allow rules and subagents onto Codex sandbox, permission profiles, execpolicy rules, custom agents, and AGENTS.md guidance, and report the mapping as partial.
- Merge existing `opencode.json` keys such as theme and user MCP servers during migrate and sync.
- Keep command names in `AGENTS.md`, including Cursor commands and hyphenated headings such as `fix-issue` / `Fix issue`.
- Refuse rollback when generated files were edited after migration unless `--force` is passed, and keep the backup.
- Make `--scope all` write `~/.codex/AGENTS.md` and route global MCP/model config to user-level OpenCode and Codex files.
- Resolve symlink targets with realpath and refuse writes or `extends:` reads that leave the allowed root.
- Report malformed `.mcp.json` and other JSON sources as lint errors.
- Strip UTF-8 BOMs and normalize generated files to LF line endings.
- Warn about leftover tool-name rewrites only when generated files still contain the original tool name.
- Keep mid-sentence rewrite casing and drop redundant `with the Read tool` phrasing.
- Warn when OpenCode or Codex is targeted without LiteLLM config.
- Hide the OpenCode-not-found note for non-OpenCode targets, mention plugin stubs only when plugins are generated, include `.gitignore` in dry-run previews, mark Claude `!`cmd`` commands partial, and skip rewriting `.rigswap/state.json` on a no-op sync.

## 0.8.2

- Make `migrate` print the same skipped-source warning as `plan`, including `--json`, when a target is a symlink, hard link, or otherwise the same file as a source.
- Rewrite tool names into grammatical phrasing, including OpenCode `` `question` `` / `` `todowrite` `` tool references, and warn when a rewrite is left unchanged.
- Stop duplicating command headings in generated `AGENTS.md`.
- Check generated OpenCode and Codex skill/command Markdown during `verify`.
- Report the 1 MB `extends:` cap even when a chunked download aborts.
- Emit Codex skills to `.agents/skills/`, matching current Codex CLI skill discovery.
- Group repeated tool-name warnings, parse symlinked `CLAUDE.md` files, and return exit code 2 for unknown commands.
- Return exit code 0 for `--help` and `--version`.
- Accept `--home` / `--global` on `plan`, `diff`, and `migrate`, and write global migrate output under the home directory.
- Keep `runCli` exit codes from leaking across in-process invocations.
- Add an end-to-end command × target × source matrix covering idempotency, rollback, JSON, and lifecycle commands.

## 0.8.1

- Treat symlink, hard-link, and case-insensitive path collisions as source-is-target: skip the write with a warning instead of writing through to `CLAUDE.md` or another source file. Rollback stays a no-op for skipped files.
- Make `--rewrite-tools` replacements read naturally in context (`Use AskUserQuestion.` → `Ask the user.`), and leave a warning when no natural phrasing is safe.
- Print the actual unified diff for `migrate --dry-run`, including `--rewrite-tools`.
- Group `verify` tool-name findings by file, line, and tool, and make coexistence warnings a short per-harness load list.
- Document Claude commands in generated `AGENTS.md` so Codex and AGENTS.md-only targets match the plan note.

## 0.8.0

- Lint harness-specific tool names in instructions, skills, commands, rules, and subagents. Findings include file, line, tool name, and target harness, and appear in `scan`, `plan`, and `verify`.
- Add a data-driven tool-name catalog covering Claude Code, Cursor, and Codex names, with a contextual matcher so ordinary English such as `task` is not flagged.
- Add opt-in `--rewrite-tools` on `plan`, `diff`, `migrate`, and `sync`. Rewrites run only on generated target files, preview as a dry-run/diff, stay rollback-compatible, and never edit source files or a source that is also a target.
- Warn when `CLAUDE.md` and `AGENTS.md` (and similar harness instruction files) coexist in the project root or nested directories, including which file each harness loads. Warnings never modify or delete those files.

## 0.7.1

- Block path-traversal writes from crafted `name` / `dirName` values in `rigswap.yaml` and inherited packs, with schema checks, emitter guards, and root-containment in `sync` / `rollback`.
- Reject `extends:` reads that escape the repo root, including local `../` paths, absolute paths outside the repo, and `npm:` subpaths that leave `node_modules/<package>`.
- Harden remote `extends:` fetching: manual redirect re-validation, HTTPS/`localhost` checks for `RIGSWAP_GITHUB_RAW_BASE`, a 1 MB download cap, optional sha256 pins, and warnings when a remote pack adds executable MCP commands, hooks, or permissive `allow` / `bypassPermissions` rules.
- Pin the GitHub Action to `rigswap@0.7.1` by default and pass Action `args` through an environment variable.
- Note repo-scope reads of `~/.claude.json` when looking up project MCP entries.

## 0.7.0

- Emit `~/.codex/config.toml` and `~/.codex/AGENTS.md` on `sync --global` when `codex` is a target, including when those files already exist, and track them in `drift --global` / `verify --global`.
- Add `rollback --all` and optional `--remove-manifest` for a full harness reset.
- Collapse redundant blank lines when `pull` merges `AGENTS.md` edits back into `rigswap.yaml`.
- Give `local-reasoning`, `local-coder`, and `local-fast` distinct default models; `doctor --live --apply` can still override them.
- Resolve remote `extends:` packs from `github:`, `npm:`, and `https://` URLs, with cache, `--offline`, schema checks, cycle/depth limits, and secret scanning.
- Add `rigswap watch` with optional `--pull`, debounce, loop prevention, and `--once`.
- Add Zed and Amp targets, plus `rigswap worktree sync` / `sync --worktrees` for sibling git worktrees.

## 0.6.1

- Stop flagging Codex `env_http_headers` and `bearer_token_env_var` environment variable names as plaintext secrets, while still catching real tokens in `http_headers`.
- Preserve Claude HTTP hook `headers` (including `${ENV_VAR}` placeholders) through `rigswap.yaml` and the OpenCode hooks compatibility plugin.
- Merge a managed block into an existing unmanaged `AGENTS.md` on `sync`, keep imported content from duplicating, and track `AGENTS.md` in `drift`.
- Emit Goose HTTP MCP servers as `streamable_http` with `headers` preserved.
