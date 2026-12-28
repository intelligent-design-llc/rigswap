# Changelog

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
