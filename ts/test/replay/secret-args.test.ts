/**
 * Core records a writeOnly tool argument as "[redacted hmac:<12 hex>]" (core c38c768). Replayed tool results must still
 * match the live call, and trace import must keep the marker. The Python twin is test_secret_args.py.
 */
import { deriveRedactKey, maskSecrets } from "@viewportai/core";
import { describe, expect, it } from "vitest";
import { redactTrajectory } from "../../src/import/index.js";
import { matchesMasked, RecordedTools } from "../../src/replay/tools.js";

const SCHEMA = {
  type: "object",
  properties: { to: { type: "string" }, api_key: { type: "string", writeOnly: true } },
};
// A key of its own, as a recording made in another process (or with another VIEWPORT_REDACT_KEY) would use.
const recordKey = deriveRedactKey("recorded-in-another-process-0123456789abcdef");
const live = { to: "ana@example.com", api_key: "sk-live-real-value" };
const recorded = maskSecrets(SCHEMA, live, recordKey) as Record<string, unknown>;

describe("writeOnly arguments in recorded tool calls", () => {
  it("core masks the recorded argument", () => {
    expect(recorded.api_key).toMatch(/^\[redacted hmac:[0-9a-f]{12}\]$/);
    expect(recorded.to).toBe("ana@example.com");
  });

  it("a recorded marker matches the live value; every other argument must still be equal", () => {
    const server = new RecordedTools({
      events: [
        { type: "tool_call", tool_name: "send_email", args: recorded, result: "first" },
        { type: "tool_call", tool_name: "send_email", args: recorded, result: "second" },
      ],
    });
    expect(server.take("send_email", { ...live, to: "bob@example.com" })).toBeUndefined();
    expect(server.take("send_email", { to: "ana@example.com" })).toBeUndefined(); // the secret is missing
    expect(server.take("send_email", live)).toEqual({ result: "first" });
    expect(server.take("send_email", { ...live, api_key: "a-different-secret" })).toEqual({ result: "second" });
    expect(server.take("send_email", live)).toBeUndefined();
  });

  it("matchesMasked: nested, arrays, and a null live value", () => {
    const m = "[redacted hmac:0123456789ab]";
    expect(matchesMasked({ a: [1, { s: m }] }, { a: [1, { s: { any: "shape" } }] })).toBe(true);
    expect(matchesMasked({ a: [1, { s: m }] }, { a: [2, { s: "x" }] })).toBe(false);
    expect(matchesMasked({ s: m }, { s: null })).toBe(false);
    expect(matchesMasked({ s: m }, { s: "x", extra: 1 })).toBe(false);
  });

  it("trace import keeps the marker, even under a key it would redact", () => {
    const t = {
      events: [
        {
          type: "tool_call" as const,
          tool_name: "send_email",
          args: { api_key: recorded.api_key, password: "hunter2" },
        },
      ],
    };
    const out = redactTrajectory(t).events[0] as { args: Record<string, unknown> };
    expect(out.args.api_key).toBe(recorded.api_key);
    expect(out.args.password).toBe("[REDACTED]");
  });
});
