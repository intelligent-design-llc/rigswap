const SECRET_VALUE_PATTERNS: RegExp[] = [
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-[A-Za-z0-9]{20,}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._\-+/=]{16,}\b/gi,
];

const SECRET_KEY_PATTERN =
  /(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|authorization|private[_-]?key|client[_-]?secret)/i;

const ENV_REF_PATTERN =
  /^(?:\$\{[A-Z0-9_]+\}|\{env:[A-Z0-9_]+\}|os\.environ\/[A-Z0-9_]+|\$[A-Z0-9_]+)$/i;

const ENV_VAR_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

const ENV_VAR_NAME_KEYS = new Set(["bearer_token_env_var", "bearerTokenEnvVar"]);

const ENV_HTTP_HEADER_CONTAINERS = new Set(["env_http_headers", "envHttpHeaders"]);

export interface SecretHit {
  path: string;
  key?: string;
  redacted: string;
  hint: string;
}

export function isEnvReference(value: string): boolean {
  const trimmed = value.trim();
  if (ENV_REF_PATTERN.test(trimmed)) {
    return true;
  }
  const withoutBearer = trimmed.replace(/^Bearer\s+/i, "").trim();
  if (withoutBearer !== trimmed && ENV_REF_PATTERN.test(withoutBearer)) {
    return true;
  }
  const stripped = trimmed
    .replace(/Bearer\s+/gi, "")
    .replace(/\$\{[A-Z0-9_]+\}/gi, "")
    .replace(/\{env:[A-Z0-9_]+\}/gi, "")
    .replace(/os\.environ\/[A-Z0-9_]+/gi, "")
    .trim();
  return stripped.length === 0 && /\$\{|\{env:|os\.environ\//i.test(trimmed);
}

export function looksLikeSecretValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || isEnvReference(trimmed)) {
    return false;
  }
  return SECRET_VALUE_PATTERNS.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(trimmed);
  });
}

export function looksLikeSecretKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key);
}

export function redactSecrets(text: string): string {
  let output = text;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    output = output.replace(pattern, (match) => redactValue(match));
  }
  return output;
}

export function redactValue(value: string): string {
  if (value.length <= 8) {
    return "[REDACTED]";
  }
  return `${value.slice(0, 4)}…[REDACTED]`;
}

export function findSecretsInText(filePath: string, text: string): SecretHit[] {
  const hits: SecretHit[] = [];
  for (const pattern of SECRET_VALUE_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      hits.push({
        path: filePath,
        redacted: redactValue(match[0]),
        hint: "Replace the plaintext secret with ${VAR} in Claude configs, {env:VAR} in OpenCode, or os.environ/VAR in LiteLLM.",
      });
    }
  }
  return hits;
}

export function findSecretsInObject(
  filePath: string,
  value: unknown,
  keyPath = "",
): SecretHit[] {
  const hits: SecretHit[] = [];
  if (typeof value === "string") {
    const key = keyPath.split(".").pop() ?? "";
    if (isCodexEnvVarNameField(keyPath, key) && isPlainEnvVarName(value) && !looksLikeSecretValue(value)) {
      return hits;
    }
    if ((looksLikeSecretKey(key) && value && !isEnvReference(value)) || looksLikeSecretValue(value)) {
      hits.push({
        path: filePath,
        key: keyPath,
        redacted: redactValue(value),
        hint: "Replace the plaintext secret with ${VAR} in Claude configs, {env:VAR} in OpenCode, or os.environ/VAR in LiteLLM.",
      });
    }
    return hits;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      hits.push(...findSecretsInObject(filePath, item, `${keyPath}[${index}]`));
    });
    return hits;
  }
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const next = keyPath ? `${keyPath}.${key}` : key;
      hits.push(...findSecretsInObject(filePath, child, next));
    }
  }
  return hits;
}

export function isPlainEnvVarName(value: string): boolean {
  return ENV_VAR_NAME_PATTERN.test(value.trim());
}

function isCodexEnvVarNameField(keyPath: string, key: string): boolean {
  if (ENV_VAR_NAME_KEYS.has(key)) {
    return true;
  }
  return keyPath
    .split(".")
    .some((part) => ENV_HTTP_HEADER_CONTAINERS.has(part.replace(/\[\d+\]$/, "")));
}

export function envVarNameFromRef(value: string): string | undefined {
  const trimmed = value.trim();
  const brace = trimmed.match(/^\$\{([A-Z0-9_]+)\}$/i);
  if (brace?.[1]) {
    return brace[1];
  }
  const opencode = trimmed.match(/^\{env:([A-Z0-9_]+)\}$/i);
  if (opencode?.[1]) {
    return opencode[1];
  }
  const litellm = trimmed.match(/^os\.environ\/([A-Z0-9_]+)$/i);
  if (litellm?.[1]) {
    return litellm[1];
  }
  const dollar = trimmed.match(/^\$([A-Z0-9_]+)$/i);
  if (dollar?.[1]) {
    return dollar[1];
  }
  return undefined;
}

export function collectEnvRefs(value: string): string[] {
  const names = new Set<string>();
  for (const match of value.matchAll(/\$\{([A-Z0-9_]+)\}/gi)) {
    if (match[1]) {
      names.add(match[1]);
    }
  }
  for (const match of value.matchAll(/\{env:([A-Z0-9_]+)\}/gi)) {
    if (match[1]) {
      names.add(match[1]);
    }
  }
  return [...names];
}

export function toOpenCodeEnv(value: string): string {
  return value.replace(/\$\{([A-Z0-9_]+)\}/gi, "{env:$1}");
}

export function placeholderEnvName(serverId: string, key: string): string {
  const raw = `${serverId}_${key}`.replace(/[^A-Za-z0-9]+/g, "_").toUpperCase();
  return raw.replace(/^_+|_+$/g, "") || "RIGSWAP_SECRET";
}
