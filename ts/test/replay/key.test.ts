import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { expandFakes } from "../../src/fake-secrets.js";
import { matchKey, stableJson } from "../../src/replay/key.js";
import {
  DEFAULT_HOSTS,
  DEFAULT_IGNORE,
  hostMatcher,
  maskSecrets,
  normalizeRequest,
  redactPath,
} from "../../src/replay/normalize.js";

interface Vectors {
  stable_json: Array<{ json: string; stable: string }>;
  keys: Array<{
    name: string;
    method: string;
    url: string;
    body: string | null;
    ignore: string[];
    normalized: string;
    key: string;
  }>;
}

const vectors = expandFakes(
  JSON.parse(readFileSync(new URL("./key-vectors.json", import.meta.url), "utf8")),
) as Vectors;

describe("stableJson (shared cross-language vectors)", () => {
  it.each(vectors.stable_json)("$json", ({ json, stable }) => {
    expect(stableJson(JSON.parse(json))).toBe(stable);
  });

  it("skips undefined members and prints undefined array items as null", () => {
    expect(stableJson({ a: undefined, b: [undefined, 1] })).toBe('{"b":[null,1]}');
  });

  it("rejects values JSON cannot hold", () => {
    expect(() => stableJson(() => 1)).toThrow(TypeError);
  });
});

describe("matchKey (shared cross-language vectors)", () => {
  it.each(vectors.keys)("$name", ({ method, url, body, ignore, normalized, key }) => {
    const n = normalizeRequest(method, new URL(url), body === null ? null : new TextEncoder().encode(body), [
      ...DEFAULT_IGNORE,
      ...ignore,
    ]);
    expect(stableJson(n)).toBe(normalized);
    expect(matchKey(n)).toBe(key);
  });

  it("ignores JSON key order and whitespace", () => {
    const a = normalizeRequest(
      "POST",
      new URL("https://api.openai.com/v1/x"),
      new TextEncoder().encode('{"a":1,"b":2}'),
      [],
    );
    const b = normalizeRequest(
      "POST",
      new URL("https://api.openai.com/v1/x"),
      new TextEncoder().encode('{ "b": 2, "a": 1.0 }'),
      [],
    );
    expect(matchKey(a)).toBe(matchKey(b));
  });
});

describe("hosts", () => {
  const match = hostMatcher([...DEFAULT_HOSTS, "llm.internal:8443"]);
  it.each([
    "https://api.openai.com/v1/chat/completions",
    "https://api.anthropic.com/v1/messages",
    "https://generativelanguage.googleapis.com/v1beta/models",
    "https://my-resource.openai.azure.com/openai/deployments/x",
    "https://bedrock-runtime.us-east-1.amazonaws.com/model/x/invoke",
    "https://us-central1-aiplatform.googleapis.com/v1/projects/p",
    "https://llm.internal:8443/v1",
  ])("intercepts %s", (url) => {
    expect(match(new URL(url))).toBe(true);
  });

  it.each([
    "https://api.openai.com.evil.example/v1",
    "https://example.com/v1",
    "https://a.b.openai.azure.com/x",
    "https://bedrock.us-east-1.amazonaws.com/x",
    "https://llm.internal/v1",
  ])("leaves %s alone", (url) => {
    expect(match(new URL(url))).toBe(false);
  });
});

describe("redaction helpers", () => {
  it("masks key shapes but not look-alikes", () => {
    expect(maskSecrets("k=sk-ant-" + "api03-abcdefghijklmnopqrstuv")).toBe("k=[REDACTED]");
    expect(maskSecrets("Authorization: Bearer eyJhbGciOi.payload.sig")).toBe("Authorization: Bearer [REDACTED]");
    expect(maskSecrets("AKIA" + "ABCDEFGHIJKLMNOP")).toBe("[REDACTED]");
    expect(maskSecrets("task-abcdefghijklmnopqrstuvwxyz")).toBe("task-abcdefghijklmnopqrstuvwxyz");
    expect(maskSecrets("sk-short")).toBe("sk-short");
  });

  it("masks Groq, xAI, Hugging Face and Google OAuth tokens", () => {
    const tail = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEF";
    for (const head of ["gsk_", "xai-", "hf_", "ya29."]) {
      expect(maskSecrets(`key ${head}${tail} end`)).toBe("key [REDACTED] end");
      expect(maskSecrets(`${head}short`)).toBe(`${head}short`);
    }
  });

  it("redacts credential query parameters and keeps the rest verbatim", () => {
    expect(redactPath("/v1/x", "?api-version=2024-10-01&API_KEY=abc&b=%20")).toBe(
      "/v1/x?api-version=2024-10-01&API_KEY=[REDACTED]&b=%20",
    );
    expect(redactPath("/v1/x", "")).toBe("/v1/x");
  });
});
