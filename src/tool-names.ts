import type { TargetId } from "./types.js";

export type ToolHarnessId =
  | "claude"
  | "codex"
  | "cursor"
  | "windsurf"
  | "copilot"
  | "opencode"
  | "aider"
  | "goose"
  | "zed"
  | "amp"
  | "cline"
  | "continue"
  | "agents-md";

export type ToolMatchKind = "identifier" | "contextual";

export interface ToolRewrite {
  equivalent?: string;
  neutral: string;
}

export interface ToolNameEntry {
  name: string;
  aliases?: string[];
  sources: ToolHarnessId[];
  match: ToolMatchKind;
  nativeOn: ToolHarnessId[];
  maps: Partial<Record<ToolHarnessId, ToolRewrite>>;
}

export interface ToolNameHit {
  tool: string;
  line: number;
  index: number;
  length: number;
  target: ToolHarnessId;
  rewrite?: ToolRewrite;
}

const NEUTRAL = {
  ask: "ask the user",
  todo: "update the task list",
  subagent: "spawn a subagent",
  fetch: "fetch the URL",
  search: "search the web",
  skill: "load the named skill",
  slash: "run the slash command",
  notebook: "edit the notebook cell",
  planEnter: "enter plan mode",
  planExit: "present the plan for approval",
  shell: "run the shell command",
  read: "read the file",
  write: "write the file",
  edit: "edit the file",
} as const;

function mapsFor(
  entries: Partial<Record<ToolHarnessId, ToolRewrite>>,
  fallback: ToolRewrite,
): Partial<Record<ToolHarnessId, ToolRewrite>> {
  const maps: Partial<Record<ToolHarnessId, ToolRewrite>> = { ...entries };
  for (const harness of ALL_TOOL_HARNESSES) {
    if (!maps[harness]) {
      maps[harness] = fallback;
    }
  }
  return maps;
}

export const ALL_TOOL_HARNESSES: ToolHarnessId[] = [
  "claude",
  "codex",
  "cursor",
  "windsurf",
  "copilot",
  "opencode",
  "aider",
  "goose",
  "zed",
  "amp",
  "cline",
  "continue",
  "agents-md",
];

export const DEFAULT_TOOL_LINT_TARGETS: TargetId[] = [
  "agents-md",
  "opencode",
  "codex",
  "cursor",
  "aider",
  "windsurf",
  "cline",
  "continue",
  "goose",
  "zed",
  "amp",
];

/**
 * Data-driven catalog of harness-specific tool names.
 * Add a row here to teach lint and --rewrite-tools about a new name.
 *
 * `identifier` names are distinctive enough to match as whole tokens.
 * `contextual` names collide with ordinary English (`Task`, `Skill`, `Read`)
 * and match only in tool-like contexts.
 */
export const TOOL_NAME_CATALOG: ToolNameEntry[] = [
  {
    name: "AskUserQuestion",
    sources: ["claude"],
    match: "identifier",
    nativeOn: ["claude"],
    maps: mapsFor({ opencode: { equivalent: "question", neutral: NEUTRAL.ask } }, { neutral: NEUTRAL.ask }),
  },
  {
    name: "TodoWrite",
    aliases: ["TodoRead"],
    sources: ["claude"],
    match: "identifier",
    nativeOn: ["claude"],
    maps: mapsFor(
      {
        opencode: { equivalent: "todowrite", neutral: NEUTRAL.todo },
        cursor: { equivalent: "todo_write", neutral: NEUTRAL.todo },
        amp: { equivalent: "todo_write", neutral: NEUTRAL.todo },
        codex: { equivalent: "update_plan", neutral: NEUTRAL.todo },
      },
      { neutral: NEUTRAL.todo },
    ),
  },
  {
    name: "WebFetch",
    sources: ["claude", "cursor"],
    match: "identifier",
    nativeOn: ["claude", "cursor"],
    maps: mapsFor(
      {
        opencode: { equivalent: "webfetch", neutral: NEUTRAL.fetch },
        amp: { equivalent: "read_web_page", neutral: NEUTRAL.fetch },
      },
      { neutral: NEUTRAL.fetch },
    ),
  },
  {
    name: "WebSearch",
    sources: ["claude", "cursor"],
    match: "identifier",
    nativeOn: ["claude", "cursor"],
    maps: mapsFor(
      {
        opencode: { equivalent: "websearch", neutral: NEUTRAL.search },
        amp: { equivalent: "web_search", neutral: NEUTRAL.search },
      },
      { neutral: NEUTRAL.search },
    ),
  },
  {
    name: "NotebookEdit",
    aliases: ["NotebookRead"],
    sources: ["claude"],
    match: "identifier",
    nativeOn: ["claude"],
    maps: mapsFor({}, { neutral: NEUTRAL.notebook }),
  },
  {
    name: "SlashCommand",
    sources: ["claude"],
    match: "identifier",
    nativeOn: ["claude"],
    maps: mapsFor({}, { neutral: NEUTRAL.slash }),
  },
  {
    name: "ExitPlanMode",
    sources: ["claude"],
    match: "identifier",
    nativeOn: ["claude"],
    maps: mapsFor({}, { neutral: NEUTRAL.planExit }),
  },
  {
    name: "EnterPlanMode",
    sources: ["claude"],
    match: "identifier",
    nativeOn: ["claude"],
    maps: mapsFor({}, { neutral: NEUTRAL.planEnter }),
  },
  {
    name: "MultiEdit",
    sources: ["claude"],
    match: "identifier",
    nativeOn: ["claude"],
    maps: mapsFor(
      {
        opencode: { equivalent: "edit", neutral: NEUTRAL.edit },
        cursor: { equivalent: "Write", neutral: NEUTRAL.edit },
        amp: { equivalent: "edit_file", neutral: NEUTRAL.edit },
        codex: { equivalent: "apply_patch", neutral: NEUTRAL.edit },
      },
      { neutral: NEUTRAL.edit },
    ),
  },
  {
    name: "BashOutput",
    aliases: ["KillShell"],
    sources: ["claude"],
    match: "identifier",
    nativeOn: ["claude"],
    maps: mapsFor({}, { neutral: "inspect or stop the background shell" }),
  },
  {
    name: "TaskCreate",
    aliases: ["TaskGet", "TaskList", "TaskUpdate", "TaskStop"],
    sources: ["claude"],
    match: "identifier",
    nativeOn: ["claude"],
    maps: mapsFor(
      {
        opencode: { equivalent: "todowrite", neutral: NEUTRAL.todo },
        codex: { equivalent: "update_plan", neutral: NEUTRAL.todo },
      },
      { neutral: NEUTRAL.todo },
    ),
  },
  {
    name: "Task",
    aliases: ["Agent"],
    sources: ["claude", "cursor", "amp"],
    match: "contextual",
    nativeOn: ["claude", "cursor", "amp", "opencode"],
    maps: mapsFor(
      {
        opencode: { equivalent: "task", neutral: NEUTRAL.subagent },
        codex: { equivalent: "spawn_agent", neutral: NEUTRAL.subagent },
      },
      { neutral: NEUTRAL.subagent },
    ),
  },
  {
    name: "Skill",
    sources: ["claude"],
    match: "contextual",
    nativeOn: ["claude", "opencode"],
    maps: mapsFor({ opencode: { equivalent: "skill", neutral: NEUTRAL.skill } }, { neutral: NEUTRAL.skill }),
  },
  {
    name: "Bash",
    sources: ["claude", "codex"],
    match: "contextual",
    nativeOn: ["claude", "codex"],
    maps: mapsFor(
      {
        opencode: { equivalent: "bash", neutral: NEUTRAL.shell },
        cursor: { equivalent: "Shell", neutral: NEUTRAL.shell },
        goose: { equivalent: "shell", neutral: NEUTRAL.shell },
      },
      { neutral: NEUTRAL.shell },
    ),
  },
  {
    name: "Read",
    sources: ["claude", "cursor"],
    match: "contextual",
    nativeOn: ["claude", "cursor", "amp"],
    maps: mapsFor({ opencode: { equivalent: "read", neutral: NEUTRAL.read } }, { neutral: NEUTRAL.read }),
  },
  {
    name: "Write",
    sources: ["claude", "cursor"],
    match: "contextual",
    nativeOn: ["claude", "cursor"],
    maps: mapsFor(
      {
        opencode: { equivalent: "write", neutral: NEUTRAL.write },
        amp: { equivalent: "create_file", neutral: NEUTRAL.write },
        codex: { equivalent: "apply_patch", neutral: NEUTRAL.write },
      },
      { neutral: NEUTRAL.write },
    ),
  },
  {
    name: "Edit",
    sources: ["claude"],
    match: "contextual",
    nativeOn: ["claude"],
    maps: mapsFor(
      {
        opencode: { equivalent: "edit", neutral: NEUTRAL.edit },
        cursor: { equivalent: "Write", neutral: NEUTRAL.edit },
        amp: { equivalent: "edit_file", neutral: NEUTRAL.edit },
        goose: { equivalent: "edit", neutral: NEUTRAL.edit },
        codex: { equivalent: "apply_patch", neutral: NEUTRAL.edit },
      },
      { neutral: NEUTRAL.edit },
    ),
  },
  {
    name: "Glob",
    sources: ["claude"],
    match: "contextual",
    nativeOn: ["claude", "opencode", "amp"],
    maps: mapsFor({ opencode: { equivalent: "glob", neutral: "find files by glob" } }, { neutral: "find files by glob" }),
  },
  {
    name: "Grep",
    sources: ["claude", "cursor"],
    match: "contextual",
    nativeOn: ["claude", "cursor", "opencode", "amp"],
    maps: mapsFor({ opencode: { equivalent: "grep", neutral: "search file contents" } }, { neutral: "search file contents" }),
  },
  {
    name: "codebase_search",
    aliases: ["todo_write", "run_terminal_cmd", "edit_file", "read_file", "delete_file"],
    sources: ["cursor"],
    match: "identifier",
    nativeOn: ["cursor"],
    maps: mapsFor(
      {
        claude: { equivalent: "Grep", neutral: "search the codebase" },
        opencode: { equivalent: "grep", neutral: "search the codebase" },
        codex: { neutral: "search the codebase" },
      },
      { neutral: "search the codebase" },
    ),
  },
  {
    name: "apply_patch",
    aliases: ["spawn_agent", "update_plan", "exec_command"],
    sources: ["codex"],
    match: "identifier",
    nativeOn: ["codex"],
    maps: mapsFor(
      {
        claude: { equivalent: "Edit", neutral: NEUTRAL.edit },
        cursor: { equivalent: "Write", neutral: NEUTRAL.edit },
        opencode: { equivalent: "edit", neutral: NEUTRAL.edit },
      },
      { neutral: "use the target harness equivalent" },
    ),
  },
  {
    name: "Shell",
    sources: ["cursor"],
    match: "contextual",
    nativeOn: ["cursor"],
    maps: mapsFor(
      {
        claude: { equivalent: "Bash", neutral: NEUTRAL.shell },
        codex: { equivalent: "Bash", neutral: NEUTRAL.shell },
        opencode: { equivalent: "bash", neutral: NEUTRAL.shell },
      },
      { neutral: NEUTRAL.shell },
    ),
  },
];

const CATALOG_BY_NAME = new Map<string, ToolNameEntry>();
for (const entry of TOOL_NAME_CATALOG) {
  CATALOG_BY_NAME.set(entry.name, entry);
  for (const alias of entry.aliases ?? []) {
    CATALOG_BY_NAME.set(alias, entry);
  }
}

export function targetToHarness(target: TargetId | string): ToolHarnessId | undefined {
  switch (target) {
    case "agents-md":
    case "opencode":
    case "codex":
    case "cursor":
    case "aider":
    case "windsurf":
    case "cline":
    case "continue":
    case "goose":
    case "zed":
    case "amp":
      return target;
    case "litellm":
      return undefined;
    default:
      return undefined;
  }
}

export function findToolNameHits(text: string, targets: Array<TargetId | string>): ToolNameHit[] {
  const harnesses = uniqueHarnesses(targets);
  if (harnesses.length === 0) {
    return [];
  }
  const hits: ToolNameHit[] = [];
  const lines = text.split("\n");
  let offset = 0;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] ?? "";
    for (const token of catalogTokens()) {
      const entry = CATALOG_BY_NAME.get(token);
      if (!entry) {
        continue;
      }
      for (const match of findTokenMatches(line, token)) {
        if (entry.match === "contextual" && !isToolLikeContext(line, match.index, token.length)) {
          continue;
        }
        for (const harness of harnesses) {
          if (entry.nativeOn.includes(harness) || isNativeName(token, harness)) {
            continue;
          }
          const rewrite = rewriteFor(entry, token, harness);
          hits.push({
            tool: token,
            line: lineIndex + 1,
            index: offset + match.index,
            length: token.length,
            target: harness,
            ...(rewrite ? { rewrite } : {}),
          });
        }
      }
    }
    offset += line.length + 1;
  }
  return dedupeHits(hits);
}

export function rewriteToolNames(
  text: string,
  target: TargetId | string,
): { text: string; rewritten: number; skipped: number } {
  const harness = targetToHarness(target) ?? (isToolHarness(target) ? target : undefined);
  if (!harness) {
    return { text, rewritten: 0, skipped: 0 };
  }
  const hits = findToolNameHits(text, [harness]).filter((hit) => hit.rewrite);
  if (hits.length === 0) {
    return { text, rewritten: 0, skipped: findToolNameHits(text, [harness]).length };
  }
  const ordered = [...hits].sort((left, right) => right.index - left.index);
  let next = text;
  let rewritten = 0;
  const seen = new Set<string>();
  for (const hit of ordered) {
    const key = `${hit.index}:${hit.length}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const edit = naturalEdit(next, hit);
    if (!edit) {
      continue;
    }
    next = `${next.slice(0, edit.start)}${edit.replacement}${next.slice(edit.end)}`;
    rewritten += 1;
  }
  return {
    text: next,
    rewritten,
    skipped: findToolNameHits(text, [harness]).length - rewritten,
  };
}

export function isRewritableToolFile(filePath: string): boolean {
  return /\.(md|mdc|txt)$/i.test(filePath);
}

function catalogTokens(): string[] {
  const tokens = new Set<string>();
  for (const entry of TOOL_NAME_CATALOG) {
    tokens.add(entry.name);
    for (const alias of entry.aliases ?? []) {
      tokens.add(alias);
    }
  }
  return [...tokens].sort((left, right) => right.length - left.length);
}

function findTokenMatches(line: string, token: string): Array<{ index: number }> {
  const matches: Array<{ index: number }> = [];
  let from = 0;
  while (from <= line.length - token.length) {
    const index = line.indexOf(token, from);
    if (index === -1) {
      break;
    }
    const before = index === 0 ? "" : (line[index - 1] ?? "");
    const after = line[index + token.length] ?? "";
    if (!isNameChar(before) && !isNameChar(after)) {
      matches.push({ index });
    }
    from = index + token.length;
  }
  return matches;
}

function isNameChar(char: string): boolean {
  return /[A-Za-z0-9_]/.test(char);
}

function isToolLikeContext(line: string, index: number, length: number): boolean {
  const before = line.slice(0, index);
  const after = line.slice(index + length);
  if (before.endsWith("`") && after.startsWith("`")) return true;
  if (before.endsWith("**") && after.startsWith("**")) return true;
  if ((before.endsWith('"') && after.startsWith('"')) || (before.endsWith("'") && after.startsWith("'"))) return true;
  if (after.startsWith("(")) return true;
  if (/\btool\s*$/i.test(before) || /^\s+tools?\b/i.test(after)) return true;
  if (/\b(?:use|call|invoke|run|via|with|using)\s+$/i.test(before)) return true;
  if (/(?:allowed-tools|disallowed-tools|tools)\s*:/i.test(line)) return true;
  return false;
}

function rewriteFor(entry: ToolNameEntry, token: string, harness: ToolHarnessId): ToolRewrite | undefined {
  if (token !== entry.name && entry.name === "apply_patch") {
    return { neutral: "use the target harness equivalent" };
  }
  if (harness === "agents-md") {
    return entry.maps["agents-md"] ?? { neutral: entry.maps.codex?.neutral ?? "use the target harness equivalent" };
  }
  return entry.maps[harness];
}

function naturalEdit(
  text: string,
  hit: ToolNameHit,
): { start: number; end: number; replacement: string } | undefined {
  if (!hit.rewrite) {
    return undefined;
  }

  const before = text.slice(0, hit.index);
  const lineStart = before.lastIndexOf("\n") + 1;
  const lineBefore = before.slice(lineStart);
  const after = text.slice(hit.index + hit.length);
  const backticked = lineBefore.endsWith("`") && after.startsWith("`");
  const callMatch = after.match(/^\([^)]*\)/);
  const toolWord = after.match(/^\s+tools?\b/i);
  const multiToolList = /\band\b/i.test(text.slice(lineStart, text.indexOf("\n", lineStart) === -1 ? undefined : text.indexOf("\n", lineStart)));
  const useEquivalent =
    Boolean(hit.rewrite.equivalent) &&
    hit.target !== "agents-md" &&
    !multiToolList &&
    (backticked || Boolean(toolWord) || Boolean(callMatch) || /\b(use|call|invoke|run)\s+(?:the\s+)?$/i.test(lineBefore));
  const forms = phraseForms(hit.rewrite.neutral);
  const toolPhrase = useEquivalent && hit.rewrite.equivalent ? `the \`${hit.rewrite.equivalent}\` tool` : undefined;

  if (callMatch) {
    const args = callMatch[0];
    if (toolPhrase) {
      return {
        start: hit.index,
        end: hit.index + hit.length + args.length,
        replacement: `${toolPhrase} ${args}`,
      };
    }
    if (/subagent/i.test(forms.neutral)) {
      return {
        start: hit.index,
        end: hit.index + hit.length + args.length,
        replacement: `a subagent ${args}`,
      };
    }
    return undefined;
  }

  const verbMatch = lineBefore.match(/\b(use|call|invoke|run)\s+(?:the\s+)?$/i);
  if (verbMatch && verbMatch.index !== undefined) {
    const end = hit.index + hit.length + (toolWord ? toolWord[0].length : 0);
    const prefix = lineBefore.slice(0, verbMatch.index);
    const sentenceStart = prefix.trim() === "" || /^\s*[-*]\s*$/.test(prefix) || /[.!?]\s+$/.test(prefix);
    const verb = sentenceStart ? capitalize(verbMatch[1] ?? "Use") : (verbMatch[1] ?? "use").toLowerCase();
    if (toolPhrase) {
      return {
        start: lineStart + verbMatch.index,
        end,
        replacement: `${verb} ${toolPhrase}`,
      };
    }
    if (toolWord && /subagent/i.test(forms.neutral)) {
      return {
        start: lineStart + verbMatch.index,
        end,
        replacement: `${verb} a subagent`,
      };
    }
    return {
      start: lineStart + verbMatch.index,
      end: hit.index + hit.length,
      replacement: sentenceStart ? forms.imperative : forms.neutral,
    };
  }

  const toolPhraseMatch = lineBefore.match(/\b(with|via|using)\s+(?:the\s+)?$/i);
  if (toolPhraseMatch && toolPhraseMatch.index !== undefined) {
    const afterTool = after.match(/^\s+tools?\b/i);
    const end = hit.index + hit.length + (afterTool ? afterTool[0].length : 0);
    const verbAlreadyPresent = new RegExp(`\\b${forms.neutral.split(" ")[0]}\\b`, "i").test(lineBefore);
    if (verbAlreadyPresent || (/\bask(?:s|ed|ing)?\b/i.test(lineBefore) && /ask/i.test(forms.neutral))) {
      const start = lineStart + toolPhraseMatch.index;
      return {
        start: start > 0 && text[start - 1] === " " ? start - 1 : start,
        end,
        replacement: "",
      };
    }
    if (toolPhrase) {
      return {
        start: hit.index,
        end,
        replacement: toolPhrase,
      };
    }
    return {
      start: lineStart + toolPhraseMatch.index,
      end,
      replacement: `by ${forms.gerund}`,
    };
  }

  if (/^\s*Tools:\s*/i.test(lineBefore) || /(?:^|,\s*)$/.test(lineBefore.trim()) && /Tools:/i.test(text.slice(lineStart, hit.index))) {
    return undefined;
  }

  if (backticked) {
    const before = lineBefore.slice(0, -1);
    if (/\buse\s+$/i.test(before) && /^\s*to ask\b/i.test(after.slice(1))) {
      const askTail = after.slice(1).replace(/^\s*to ask\b/i, "");
      return { start: lineStart + before.toLowerCase().lastIndexOf("use"), end: hit.index + hit.length + 1 + (after.slice(1).length - askTail.length), replacement: "Ask the user" };
    }
    if (/\bthe\s+$/i.test(before) && /^\s+tool\b/i.test(after.slice(1))) {
      const noun = /task list/i.test(forms.noun) ? "task list" : forms.noun;
      return { start: hit.index - 1, end: hit.index + hit.length + 1, replacement: noun };
    }
    return {
      start: hit.index - 1,
      end: hit.index + hit.length + 1,
      replacement: forms.noun,
    };
  }

  if (toolPhrase) {
    return { start: hit.index, end: hit.index + hit.length, replacement: toolPhrase };
  }

  const sentenceStart = lineBefore.trim() === "" || /[.!?]\s+$/.test(lineBefore) || /^\s*[-*]\s+$/.test(lineBefore);
  if (sentenceStart) {
    return { start: hit.index, end: hit.index + hit.length, replacement: forms.imperative };
  }

  if (/\b(ask|asking)\b/i.test(lineBefore) && /ask/i.test(forms.neutral)) {
    return undefined;
  }

  return { start: hit.index, end: hit.index + hit.length, replacement: forms.neutral };
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1).toLowerCase();
}

function phraseForms(neutral: string): { neutral: string; imperative: string; gerund: string; noun: string } {
  const imperative = neutral.charAt(0).toUpperCase() + neutral.slice(1);
  const gerund = gerundFor(neutral);
  return { neutral, imperative, gerund, noun: neutral };
}

function gerundFor(neutral: string): string {
  const [verb, ...rest] = neutral.split(" ");
  if (!verb) {
    return neutral;
  }
  const irregular: Record<string, string> = {
    ask: "asking",
    update: "updating",
    spawn: "spawning",
    fetch: "fetching",
    search: "searching",
    load: "loading",
    run: "running",
    edit: "editing",
    enter: "entering",
    present: "presenting",
    read: "reading",
    write: "writing",
    find: "finding",
    use: "using",
    inspect: "inspecting",
  };
  const gerundVerb = irregular[verb] ?? (verb.endsWith("e") ? `${verb.slice(0, -1)}ing` : `${verb}ing`);
  return [gerundVerb, ...rest].join(" ");
}

function isNativeName(token: string, harness: ToolHarnessId): boolean {
  for (const entry of TOOL_NAME_CATALOG) {
    if (!entry.nativeOn.includes(harness)) {
      continue;
    }
    if (entry.name === token || entry.aliases?.includes(token)) {
      return true;
    }
    if (entry.maps[harness]?.equivalent === token) {
      return true;
    }
  }
  return false;
}

function uniqueHarnesses(targets: Array<TargetId | string>): ToolHarnessId[] {
  const harnesses: ToolHarnessId[] = [];
  for (const target of targets) {
    const harness = targetToHarness(target) ?? (isToolHarness(target) ? target : undefined);
    if (harness && !harnesses.includes(harness)) {
      harnesses.push(harness);
    }
  }
  return harnesses;
}

function isToolHarness(value: string): value is ToolHarnessId {
  return (ALL_TOOL_HARNESSES as string[]).includes(value);
}

function dedupeHits(hits: ToolNameHit[]): ToolNameHit[] {
  const seen = new Set<string>();
  const result: ToolNameHit[] = [];
  for (const hit of hits) {
    const key = `${hit.line}:${hit.index}:${hit.tool}:${hit.target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(hit);
  }
  return result;
}
