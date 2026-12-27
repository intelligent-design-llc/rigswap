import { describe, expect, it } from "vitest";
import { parseFrontmatter } from "../src/frontmatter.js";
import { detectLogicalTier, detectTier, logicalTierFor, mapSecretValue, rewriteModelRef } from "../src/mappers.js";
import { redactSecrets } from "../src/secrets.js";

describe("mappers and secrets", () => {
  it("maps Claude model aliases to logical tiers", () => {
    expect(detectTier("opus")).toBe("opus");
    expect(detectTier("claude-sonnet-4-5")).toBe("sonnet");
    expect(logicalTierFor("haiku")).toBe("local-fast");
    expect(rewriteModelRef("haiku")).toBe("litellm/local-fast");
  });

  it("maps Codex and OpenAI commercial models onto local tiers", () => {
    expect(detectLogicalTier("o3")).toBe("local-reasoning");
    expect(detectLogicalTier("o4-mini")).toBe("local-fast");
    expect(detectLogicalTier("gpt-5")).toBe("local-reasoning");
    expect(detectLogicalTier("gpt-5-mini")).toBe("local-fast");
    expect(detectLogicalTier("gpt-4o")).toBe("local-coder");
    expect(rewriteModelRef("gpt-5")).toBe("litellm/local-reasoning");
  });

  it("rewrites env refs and never keeps plaintext MCP secrets", () => {
    expect(mapSecretValue("github", "GITHUB_TOKEN", "${GITHUB_TOKEN}").value).toBe("{env:GITHUB_TOKEN}");
    expect(mapSecretValue("docs", "Authorization", "Bearer ${DOCS_TOKEN}").value).toBe("Bearer {env:DOCS_TOKEN}");
    const rewritten = mapSecretValue("leaky", "API_KEY", "sk-ant-fakeSecretValueForRedactionTests99");
    expect(rewritten.value).toBe("{env:LEAKY_API_KEY}");
    expect(rewritten.rewrittenSecret).toBe(true);
  });

  it("redacts secret values in text", () => {
    expect(redactSecrets("token sk-ant-fakeSecretValueForRedactionTests99")).not.toContain(
      "sk-ant-fakeSecretValueForRedactionTests99",
    );
  });

  it("reports invalid YAML frontmatter", () => {
    const parsed = parseFrontmatter("---\nname: [unterminated\n---\nbody\n");
    expect(parsed.error).toMatch(/Invalid YAML frontmatter/);
  });
});
