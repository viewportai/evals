import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { capture, query } from "../../src/claude-agent-sdk/index.js";
import { memoryFixtureStore, trace } from "../../src/index.js";
import { uninstallReplay } from "../../src/replay/index.js";
import { reply, script, toolCall } from "../../src/testing/index.js";
import { resetRunIndexes } from "../../src/trace/context.js";

// The SDK runs Claude Code as a child process; its platform binary is an optional dependency.
const hasBinary = (() => {
  try {
    createRequire(import.meta.url).resolve(
      `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`,
    );
    return true;
  } catch {
    return false;
  }
})();

const cwd = mkdtempSync(join(tmpdir(), "viewport-cas-"));
const base = (env: Record<string, string>): Options => ({
  cwd,
  permissionMode: "bypassPermissions",
  allowDangerouslySkipPermissions: true,
  settingSources: [],
  env: { ...process.env, ...env },
});
const bashThenReply = () => script(toolCall("Bash", { command: "echo hi", description: "say hi" }), reply("Said hi."));

async function run(options: Options): Promise<unknown> {
  let out: unknown;
  for await (const m of query({ prompt: "say hi", options }))
    if (m.type === "result" && m.subtype === "success") out = m.result;
  return out;
}

describe.skipIf(!hasBinary)("claude-agent-sdk capture (real Claude Code child process)", { timeout: 60_000 }, () => {
  afterAll(() => uninstallReplay());
  beforeEach(() => resetRunIndexes());

  it("captures tool calls from hooks and model calls from the message stream", async () => {
    const model = bashThenReply();
    const fake = await model.claudeAgentSdk();
    let mine = 0;
    try {
      const options = base(fake.env);
      options.hooks = { PostToolUse: [{ hooks: [async () => (mine++, {})] }] };
      const t = await trace(() => run(options), { fixture: false, instrument: false });
      expect(t.output).toBe("Said hi.");
      expect(mine).toBe(1); // the user's own hook still runs
      expect(t.toolCalls).toMatchObject([
        { tool_name: "Bash", call_id: "call_1_1", args: { command: "echo hi" }, result: { stdout: "hi" } },
      ]);
      expect(t.modelCalls.map((m) => [m.response_id, m.provider, m.finish_reason])).toEqual([
        ["fake_1", "anthropic", "tool_use"],
        ["fake_2", "anthropic", "end_turn"],
      ]);
      expect(t.modelCalls[0]?.usage?.input_tokens).toBe(100);
      model.assertConsumed();
    } finally {
      await fake.close();
    }
  });

  it("records through the replay proxy, then replays with the server gone", async () => {
    const store = memoryFixtureStore();
    const fake = await bashThenReply().claudeAgentSdk();
    const opts = {
      instrument: false,
      store,
      fixture: "/v/cas.fixture.json",
      replay: { hosts: ["127.0.0.1"] },
    } as const;
    const recorded = await trace(() => run(base(fake.env)), { ...opts, mode: "record" });
    await fake.close();
    resetRunIndexes();
    const replayed = await trace(() => run(base(fake.env)), { ...opts, mode: "replay" });
    expect(replayed.output).toBe(recorded.output);
    expect(replayed.toolNames).toEqual(["Bash"]);
    expect(store.files.get(opts.fixture)?.runs[0]?.exchanges?.length).toBeGreaterThanOrEqual(2);
  });
});

describe("claude-agent-sdk capture() hooks", () => {
  it("appends capture hooks after the user's own and keeps other options", () => {
    const mine = { hooks: [async () => ({})] };
    const options = capture({ model: "claude-sonnet-4-6", hooks: { PreToolUse: [mine] } });
    expect(options.model).toBe("claude-sonnet-4-6");
    expect(options.hooks?.PreToolUse?.[0]).toBe(mine);
    expect(options.hooks?.PreToolUse).toHaveLength(2);
    expect(Object.keys(options.hooks ?? {}).sort()).toEqual([
      "PostToolUse",
      "PostToolUseFailure",
      "PreToolUse",
      "SubagentStart",
      "SubagentStop",
    ]);
  });

  it("maps hook inputs to tool and subagent events", async () => {
    const events: Array<Record<string, unknown>> = [];
    const options = capture({}, { sink: (e) => events.push(e as unknown as Record<string, unknown>) });
    const hook = (name: string) => options.hooks?.[name as "PreToolUse"]?.[0]?.hooks[0];
    const sig = { signal: new AbortController().signal };
    const call = (name: string, input: Record<string, unknown>) =>
      hook(name)?.({ hook_event_name: name, ...input } as never, undefined, sig);
    await call("SubagentStart", { agent_id: "a1", agent_type: "researcher" });
    await call("PreToolUse", { tool_name: "Read", tool_input: { path: "x" }, tool_use_id: "t1", agent_id: "a1" });
    await call("PostToolUseFailure", {
      tool_name: "Read",
      tool_input: { path: "x" },
      tool_use_id: "t1",
      error: "ENOENT",
      agent_id: "a1",
    });
    await call("SubagentStop", { agent_id: "a1", agent_type: "researcher", last_assistant_message: "nothing found" });
    expect(events).toMatchObject([
      {
        type: "tool_call",
        tool_name: "Read",
        call_id: "t1",
        parent_id: "cas_a1",
        error: { type: "ToolError", message: "ENOENT" },
      },
      { type: "agent", id: "cas_a1", name: "researcher", output: "nothing found" },
    ]);
  });
});
