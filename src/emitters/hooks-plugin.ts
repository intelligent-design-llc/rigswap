import type { HookGroup, OpenCodeVersion } from "../types.js";

const EXECUTABLE_EVENTS = new Set([
  "PreToolUse",
  "PostToolUse",
  "SessionStart",
  "UserPromptSubmit",
  "Stop",
  "SubagentStop",
  "Notification",
]);

const EXECUTABLE_HANDLER_TYPES = new Set(["command", "http"]);

export function renderClaudeHooksPlugin(hooks: HookGroup[], version: OpenCodeVersion): string {
  const serialized = JSON.stringify(
    hooks.map((hook) => ({
      event: hook.event,
      matcher: hook.matcher ?? "",
      handlers: hook.handlers.map((handler) => ({
        type: handler.type,
        command: handler.command ?? "",
        url: handler.url ?? "",
        prompt: handler.prompt ?? "",
        timeout: handler.timeout ?? 0,
        headers: handler.headers ?? {},
        allowedEnvVars: handler.allowedEnvVars ?? [],
        model: handler.model ?? "",
      })),
    })),
    null,
    2,
  );

  const runtime = sharedRuntime(serialized);
  if (version === "v1") {
    return `${runtime}
const ClaudeHooksCompat = async () => {
  return {
    "tool.execute.before": async (
      input: { tool: string },
      output: { args: unknown },
    ) => {
      await handleToolExecuteBefore({ tool: input.tool, args: output.args });
    },
    "tool.execute.after": async (
      input: { tool: string },
      output: { args: unknown },
    ) => {
      await handleToolExecuteAfter({ tool: input.tool, args: output.args });
    },
    "chat.message": async (
      _input: unknown,
      output: { message?: unknown; parts?: unknown },
    ) => {
      await runLifecycleHooks("UserPromptSubmit", {
        prompt: output.parts ?? output.message ?? {},
      });
    },
    event: async (input: { event?: { type?: string; properties?: unknown } }) => {
      const type = input.event?.type ?? "";
      if (type === "session.created") {
        await runLifecycleHooks("SessionStart", input.event?.properties ?? {});
      }
      if (type === "session.idle" || type === "session.error") {
        await runLifecycleHooks("Stop", input.event?.properties ?? {});
      }
      if (type === "permission.asked" || type === "permission.updated") {
        await runLifecycleHooks("Notification", input.event?.properties ?? {});
      }
    },
  };
};

export default ClaudeHooksCompat;
`;
  }

  return `${runtime}
export default {
  id: "rigswap-claude-hooks-compat",
  async setup(ctx: {
    tool: {
      hook: (
        name: "execute.before" | "execute.after",
        callback: (event: { tool: string; input: unknown }) => Promise<void>,
      ) => Promise<unknown>;
    };
    session?: {
      hook?: (
        name: "prompt",
        callback: (event: { prompt?: unknown; input?: unknown }) => Promise<void>,
      ) => Promise<unknown>;
    };
    event?: {
      subscribe?: (
        callback: (event: { type?: string; data?: unknown; properties?: unknown }) => Promise<void> | void,
      ) => Promise<unknown> | unknown;
    };
  }) {
    await ctx.tool.hook("execute.before", async (event) => {
      await handleToolExecuteBefore({ tool: event.tool, args: event.input });
    });
    await ctx.tool.hook("execute.after", async (event) => {
      await handleToolExecuteAfter({ tool: event.tool, args: event.input });
    });
    if (ctx.session?.hook) {
      await ctx.session.hook("prompt", async (event) => {
        await runLifecycleHooks("UserPromptSubmit", {
          prompt: event.prompt ?? event.input ?? {},
        });
      });
    }
    if (ctx.event?.subscribe) {
      await ctx.event.subscribe(async (event) => {
        const type = event.type ?? "";
        const payload = event.data ?? event.properties ?? {};
        if (type === "session.created") {
          await runLifecycleHooks("SessionStart", payload);
        }
        if (
          type === "session.idle" ||
          type === "session.execution.succeeded" ||
          type === "session.execution.failed" ||
          type === "session.execution.interrupted"
        ) {
          await runLifecycleHooks("Stop", payload);
        }
        if (type === "permission.asked") {
          await runLifecycleHooks("Notification", payload);
        }
      });
    }
  },
};
`;
}

export function hookPluginHasPartialEvents(hooks: HookGroup[]): boolean {
  return hooks.some(
    (hook) =>
      !EXECUTABLE_EVENTS.has(hook.event) ||
      hook.handlers.some(
        (handler) =>
          !EXECUTABLE_HANDLER_TYPES.has(handler.type) ||
          (handler.type === "command" && !handler.command) ||
          (handler.type === "http" && !handler.url) ||
          handler.type === "prompt",
      ),
  );
}

export function describeHookConversion(hooks: HookGroup[]): string[] {
  const notes: string[] = [];
  for (const hook of hooks) {
    for (const handler of hook.handlers) {
      if (handler.type === "prompt") {
        notes.push(
          `[PARTIAL] ${hook.event} prompt hook needs an LLM callback; OpenCode plugin records the prompt and skips evaluation.`,
        );
      } else if (handler.type === "http" && handler.url) {
        notes.push(`${hook.event} HTTP hook POSTs JSON to the configured URL with env-substituted headers.`);
      } else if (handler.type !== "command") {
        notes.push(`[PARTIAL] ${hook.event} ${handler.type} hook cannot be executed in OpenCode.`);
      }
      if (!EXECUTABLE_EVENTS.has(hook.event) && handler.type === "command") {
        notes.push(`[PARTIAL] ${hook.event} is recorded for manual review; OpenCode has no matching lifecycle hook.`);
      }
    }
  }
  return notes;
}

function sharedRuntime(serializedHooks: string): string {
  return `import { spawn } from "node:child_process";

/**
 * Claude Code hook compatibility plugin generated by rigswap.
 * Command and HTTP hooks for PreToolUse / PostToolUse are executed for real.
 * SessionStart, UserPromptSubmit, Stop, and Notification map onto OpenCode lifecycle hooks when present.
 * Prompt hooks and unsupported events stay [PARTIAL] and are skipped.
 */

interface ClaudeHookHandler {
  type: string;
  command: string;
  url: string;
  prompt: string;
  timeout: number;
  headers: Record<string, string>;
  allowedEnvVars: string[];
  model: string;
}

interface ClaudeHookGroup {
  event: string;
  matcher: string;
  handlers: ClaudeHookHandler[];
}

interface ClaudeHookPayload {
  hook_event_name: string;
  tool_name: string;
  tool_input: unknown;
  prompt?: unknown;
  session?: unknown;
}

interface HookRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

const HOOKS: ClaudeHookGroup[] = ${serializedHooks};

const TOOL_ALIASES: Record<string, string[]> = {
  bash: ["bash", "shell", "Bash"],
  shell: ["bash", "shell", "Bash"],
  read: ["read", "Read"],
  edit: ["edit", "write", "Edit", "Write"],
  write: ["edit", "write", "Edit", "Write"],
  grep: ["grep", "Grep"],
  glob: ["glob", "Glob"],
  webfetch: ["webfetch", "WebFetch"],
  websearch: ["websearch", "WebSearch"],
};

const EXECUTABLE_EVENTS = new Set([
  "PreToolUse",
  "PostToolUse",
  "SessionStart",
  "UserPromptSubmit",
  "Stop",
  "SubagentStop",
  "Notification",
]);

async function handleToolExecuteBefore(input: {
  tool: string;
  args: unknown;
}): Promise<void> {
  await runMatchingHooks("PreToolUse", input.tool, input.args, true);
}

async function handleToolExecuteAfter(input: {
  tool: string;
  args: unknown;
}): Promise<void> {
  await runMatchingHooks("PostToolUse", input.tool, input.args, false);
}

async function runLifecycleHooks(event: string, extra: unknown): Promise<void> {
  await runMatchingHooks(event, "", extra, event === "UserPromptSubmit" || event === "SubagentStop");
}

async function runMatchingHooks(
  event: string,
  tool: string,
  args: unknown,
  blocking: boolean,
): Promise<void> {
  const projectDir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  for (const group of HOOKS) {
    if (group.event !== event) {
      if (!EXECUTABLE_EVENTS.has(group.event)) {
        // [PARTIAL] unsupported Claude hook event
      }
      continue;
    }
    if (tool && !matcherMatches(group.matcher, tool)) {
      continue;
    }
    for (const handler of group.handlers) {
      const payload: ClaudeHookPayload = {
        hook_event_name: event,
        tool_name: tool ? claudeToolName(tool) : "",
        tool_input: args ?? {},
        prompt: event === "UserPromptSubmit" ? args : undefined,
        session: event === "SessionStart" || event === "Stop" ? args : undefined,
      };
      if (handler.type === "command" && handler.command) {
        const result = await runCommandHook(handler.command, payload, projectDir, handler.timeout);
        if (!blocking) {
          continue;
        }
        const blocked = interpretBlock(result);
        if (blocked) {
          throw new Error(blocked);
        }
        continue;
      }
      if (handler.type === "http" && handler.url) {
        const result = await runHttpHook(handler, payload);
        if (!blocking) {
          if (result.code >= 400) {
            // Non-blocking lifecycle HTTP failures are reported and skipped.
          }
          continue;
        }
        const blocked = interpretHttpBlock(result);
        if (blocked) {
          throw new Error(blocked);
        }
        continue;
      }
      if (handler.type === "prompt") {
        // [PARTIAL] prompt hook: no LLM callback is available in this runtime
        const evaluated = await evaluatePromptHook(handler, payload);
        if (blocking && evaluated) {
          throw new Error(evaluated);
        }
        continue;
      }
      // [PARTIAL] non-command Claude hook handler
    }
  }
}

function matcherMatches(matcher: string, tool: string): boolean {
  const trimmed = matcher.trim();
  if (!trimmed || trimmed === "*") {
    return true;
  }
  const candidates = toolCandidates(tool);
  try {
    const regex = new RegExp(trimmed);
    if (candidates.some((candidate) => regex.test(candidate))) {
      return true;
    }
  } catch {
    // fall through to literal comparison
  }
  return candidates.some((candidate) => candidate.toLowerCase() === trimmed.toLowerCase());
}

function toolCandidates(tool: string): string[] {
  const lowered = tool.toLowerCase();
  const aliases = TOOL_ALIASES[lowered] ?? [tool, lowered];
  return [...new Set([tool, lowered, ...aliases])];
}

function claudeToolName(tool: string): string {
  switch (tool.toLowerCase()) {
    case "bash":
    case "shell":
      return "Bash";
    case "read":
      return "Read";
    case "edit":
    case "write":
      return "Edit";
    case "grep":
      return "Grep";
    case "glob":
      return "Glob";
    case "webfetch":
      return "WebFetch";
    case "websearch":
      return "WebSearch";
    default:
      return tool;
  }
}

function interpretBlock(result: HookRunResult): string | undefined {
  const parsed = parseHookJson(result.stdout) ?? parseHookJson(result.stderr);
  const decision = stringField(parsed, "decision") ?? stringField(parsed, "permissionDecision");
  const reason =
    stringField(parsed, "reason") ??
    stringField(parsed, "permissionDecisionReason") ??
    result.stderr.trim() ??
    result.stdout.trim();
  if (result.code === 2 || decision === "block" || decision === "deny") {
    return reason || "Claude PreToolUse hook blocked this tool call.";
  }
  return undefined;
}

function interpretHttpBlock(result: HookRunResult): string | undefined {
  if (result.code >= 400) {
    return result.stderr.trim() || result.stdout.trim() || \`Claude HTTP hook failed with status \${result.code}.\`;
  }
  return interpretBlock({ ...result, code: result.code >= 200 && result.code < 300 ? 0 : result.code });
}

function parseHookJson(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function stringField(value: Record<string, unknown> | undefined, key: string): string | undefined {
  const field = value?.[key];
  return typeof field === "string" && field.trim() ? field : undefined;
}

function extractClaudeFilePath(toolInput: unknown): string | undefined {
  if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) {
    return undefined;
  }
  const record = toolInput as Record<string, unknown>;
  const candidate = record.file_path ?? record.filePath ?? record.path;
  return typeof candidate === "string" && candidate ? candidate : undefined;
}

function hookEnv(payload: ClaudeHookPayload, projectDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLAUDE_PROJECT_DIR: projectDir,
    CLAUDE_TOOL_INPUT: JSON.stringify(payload.tool_input ?? {}),
    CLAUDE_TOOL_NAME: payload.tool_name,
  };
  const filePath = extractClaudeFilePath(payload.tool_input);
  if (filePath) {
    env.CLAUDE_FILE_PATH = filePath;
  }
  return env;
}

function timeoutMs(timeoutSeconds: number): number {
  return timeoutSeconds > 0 ? timeoutSeconds * 1000 : 30_000;
}

function runCommandHook(
  command: string,
  payload: ClaudeHookPayload,
  projectDir: string,
  timeoutSeconds: number,
): Promise<HookRunResult> {
  return new Promise((resolve, reject) => {
    const isWin = process.platform === "win32";
    const child = spawn(isWin ? "cmd.exe" : "/bin/sh", isWin ? ["/d", "/s", "/c", command] : ["-c", command], {
      cwd: projectDir,
      env: hookEnv(payload, projectDir),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(\`Claude hook timed out: \${command}\`));
    }, timeoutMs(timeoutSeconds));
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    child.stdin.end(\`\${JSON.stringify(payload)}\\n\`);
  });
}

function interpolateHeaderValue(value: string, allowedEnvVars: string[]): string {
  const allowed = new Set(allowedEnvVars);
  const replace = (name: string): string => {
    if (allowed.size > 0 && !allowed.has(name)) {
      return "";
    }
    return process.env[name] ?? "";
  };
  return value
    .replace(/\\$\\{([A-Za-z_][A-Za-z0-9_]*)\\}/g, (_match, name: string) => replace(name))
    .replace(/\\$([A-Za-z_][A-Za-z0-9_]*)/g, (_match, name: string) => replace(name));
}

async function runHttpHook(handler: ClaudeHookHandler, payload: ClaudeHookPayload): Promise<HookRunResult> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  for (const [key, value] of Object.entries(handler.headers ?? {})) {
    headers[key] = interpolateHeaderValue(value, handler.allowedEnvVars ?? []);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs(handler.timeout));
  try {
    const response = await fetch(handler.url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const stdout = await response.text();
    return { code: response.status, stdout, stderr: "" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { code: 599, stdout: "", stderr: message };
  } finally {
    clearTimeout(timer);
  }
}

async function evaluatePromptHook(
  handler: ClaudeHookHandler,
  payload: ClaudeHookPayload,
): Promise<string | undefined> {
  const callback = (globalThis as { rigswapEvaluatePromptHook?: (input: unknown) => Promise<unknown> })
    .rigswapEvaluatePromptHook;
  if (typeof callback !== "function") {
    return undefined;
  }
  const prompt = handler.prompt.includes("$ARGUMENTS")
    ? handler.prompt.replaceAll("$ARGUMENTS", JSON.stringify(payload))
    : \`\${handler.prompt}\\n\${JSON.stringify(payload)}\`;
  const result = await callback({ prompt, payload, model: handler.model });
  if (!result || typeof result !== "object") {
    return undefined;
  }
  const record = result as Record<string, unknown>;
  if (record.ok === false) {
    return typeof record.reason === "string" && record.reason ? record.reason : "Claude prompt hook blocked this action.";
  }
  return undefined;
}
`;
}
