# Changelog

## 0.6.1

- Stop flagging Codex `env_http_headers` and `bearer_token_env_var` environment variable names as plaintext secrets, while still catching real tokens in `http_headers`.
- Preserve Claude HTTP hook `headers` (including `${ENV_VAR}` placeholders) through `rigswap.yaml` and the OpenCode hooks compatibility plugin.
- Merge a managed block into an existing unmanaged `AGENTS.md` on `sync`, keep imported content from duplicating, and track `AGENTS.md` in `drift`.
- Emit Goose HTTP MCP servers as `streamable_http` with `headers` preserved.
