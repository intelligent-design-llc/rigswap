#!/usr/bin/env bash
# Demo hook: reject empty Bash commands.
if [[ -z "${CLAUDE_TOOL_INPUT:-}" ]]; then
  echo "empty command" >&2
  exit 2
fi
exit 0
