import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AgentInput } from "../src/agent.js";
import { anthropicToolLoop, type AnthropicMessage } from "../src/adapters/anthropic.js";
import { fromFunction } from "../src/adapters/function.js";
import { openaiToolLoop, type OpenAIChatCompletion } from "../src/adapters/openai.js";
import { fromOtelTrace } from "../src/adapters/otel.js";
import type { ToolSet } from "../src/adapters/tools.js";
import { toolCalls } from "../src/trajectory.js";

const input = (prompt: string): AgentInput => ({
  messages: [{ role: "user", content: prompt }],
  prompt,
  context: {},
  caseId: "t",
  turn: 0,
  signal: new AbortController().signal,
});

const weatherTools: ToolSet = {
  get_weather: {
    description: "Weather for a city",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
    handler: ({ city }) => {
      if (city === "Atlantis") throw new Error("unknown city");
      return { city, temp_c: 18 };
    },
  },
};

describe("fromFunction", () => {
  it("records wrapped tools, model calls and output", async () => {
    const agent = fromFunction(async (inp, rec) => {
      const add = rec.tool("add", async ({ a, b }: { a: number; b: number }) => a + b);
      rec.modelCall({ model: "m", input_tokens: 10, output_tokens: 2 });
      const sum = await add({ a: 2, b: 3 });
      return `${inp.prompt}: ${sum}`;
    });
    const t = await agent.run(input("sum"));
    expect(t.output).toBe("sum: 5");
    expect(t.events.map((e) => e.type)).toEqual(["model_call", "tool_call"]);
    expect(toolCalls(t)[0]).toMatchObject({ name: "add", args: { a: 2, b: 3 }, result: 5 });
    expect(t.latency_ms).toBeGreaterThanOrEqual(0);
  });

  it("captures thrown errors with the events recorded so far", async () => {
    const agent = fromFunction(async (_inp, rec) => {
      const bad = rec.tool("explode", () => {
        throw new Error("boom");
      });
      await bad({});
    });
    const t = await agent.run(input("x"));
    expect(t.error).toBe("boom");
    expect(toolCalls(t)[0]).toMatchObject({ name: "explode", error: "boom" });
  });
});

describe("openaiToolLoop", () => {
  it("runs the tool loop and records usage", async () => {
    const replies: OpenAIChatCompletion[] = [
      {
        model: "gpt-test",
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                { id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"Lisbon"}' } },
                { id: "c2", type: "function", function: { name: "get_weather", arguments: '{"city":"Atlantis"}' } },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 50, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 10 } },
      },
      {
        model: "gpt-test",
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Lisbon is 18C." } }],
        usage: { prompt_tokens: 90, completion_tokens: 8 },
      },
    ];
    const bodies: Array<Record<string, unknown>> = [];
    const client = {
      chat: {
        completions: {
          create: async (body: Record<string, unknown>) => {
            bodies.push(structuredClone(body));
            return replies.shift()!;
          },
        },
      },
    };
    const t = await openaiToolLoop({ client, model: "gpt-test", tools: weatherTools, system: "Be brief." }).run(input("weather?"));
    expect(t.error).toBeUndefined();
    expect(t.output).toBe("Lisbon is 18C.");
    expect(t.events.filter((e) => e.type === "model_call")).toMatchObject([
      { model: "gpt-test", input_tokens: 40, cache_read_tokens: 10, output_tokens: 20 },
      { input_tokens: 90, output_tokens: 8 },
    ]);
    expect(toolCalls(t)).toMatchObject([
      { name: "get_weather", args: { city: "Lisbon" }, result: { city: "Lisbon", temp_c: 18 } },
      { name: "get_weather", args: { city: "Atlantis" }, error: "unknown city" },
    ]);
    const second = bodies[1]!["messages"] as Array<{ role: string; tool_call_id?: string; content: string }>;
    expect(second[0]).toEqual({ role: "system", content: "Be brief." });
    expect(second.filter((m) => m.role === "tool").map((m) => m.tool_call_id)).toEqual(["c1", "c2"]);
  });

  it("fails after maxTurns", async () => {
    const client = {
      chat: {
        completions: {
          create: async (): Promise<OpenAIChatCompletion> => ({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [{ id: "c", function: { name: "get_weather", arguments: '{"city":"X"}' } }],
                },
              },
            ],
          }),
        },
      },
    };
    const t = await openaiToolLoop({ client, model: "m", tools: weatherTools, maxTurns: 2 }).run(input("loop"));
    expect(t.error).toMatch(/exceeded maxTurns \(2\)/);
    expect(toolCalls(t)).toHaveLength(2);
  });
});

describe("anthropicToolLoop", () => {
  it("sends tool results in one user message and records usage", async () => {
    const replies: AnthropicMessage[] = [
      {
        model: "claude-opus-5-5",
        stop_reason: "tool_use",
        content: [
          { type: "text", text: "Checking." },
          { type: "tool_use", id: "tu1", name: "get_weather", input: { city: "Lisbon" } },
          { type: "tool_use", id: "tu2", name: "get_weather", input: { city: "Atlantis" } },
        ],
        usage: { input_tokens: 300, output_tokens: 40, cache_read_input_tokens: 100 },
      },
      {
        model: "claude-opus-5-5",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Lisbon: 18C. Atlantis is not a real city." }],
        usage: { input_tokens: 420, output_tokens: 15 },
      },
    ];
    const bodies: any[] = [];
    const client = {
      messages: {
        create: async (body: unknown) => {
          bodies.push(structuredClone(body));
          return replies.shift()!;
        },
      },
    };
    const t = await anthropicToolLoop({ client, model: "claude-opus-5-5", tools: weatherTools, system: "Be brief." }).run(
      input("weather?"),
    );
    expect(t.error).toBeUndefined();
    expect(t.output).toBe("Lisbon: 18C. Atlantis is not a real city.");
    expect(bodies[0]).toMatchObject({ model: "claude-opus-5-5", max_tokens: 16000, system: "Be brief." });
    expect(bodies[0].tools[0]).toMatchObject({ name: "get_weather", input_schema: { type: "object" } });
    const last = bodies[1].messages.at(-1);
    expect(last.role).toBe("user");
    expect(last.content).toEqual([
      { type: "tool_result", tool_use_id: "tu1", content: '{"city":"Lisbon","temp_c":18}' },
      { type: "tool_result", tool_use_id: "tu2", content: "unknown city", is_error: true },
    ]);
    expect(t.events.filter((e) => e.type === "model_call")[0]).toMatchObject({ input_tokens: 300, cache_read_tokens: 100, stop_reason: "tool_use" });
  });

  it("treats a refusal as an error", async () => {
    const client = {
      messages: { create: async (): Promise<AnthropicMessage> => ({ stop_reason: "refusal", content: [] }) },
    };
    const t = await anthropicToolLoop({ client, model: "m", tools: {} }).run(input("x"));
    expect(t.error).toMatch(/refusal/);
  });
});

describe("fromOtelTrace", () => {
  const trace = JSON.parse(readFileSync(new URL("../../examples/ts/otel/trace.json", import.meta.url), "utf8"));

  it("maps GenAI spans to model and tool calls", () => {
    const t = fromOtelTrace(trace);
    expect(t.events.map((e) => (e.type === "tool_call" ? e.name : e.type))).toEqual([
      "model_call",
      "search_flights",
      "model_call",
      "hold_seat",
      "model_call",
    ]);
    expect(t.events[0]).toMatchObject({ model: "claude-sonnet-5-5", input_tokens: 812, output_tokens: 64, latency_ms: 900, stop_reason: "tool_use" });
    expect(toolCalls(t)[0]).toMatchObject({ args: { from: "JFK", to: "LIS" }, id: "toolu_01" });
    expect(t.output).toMatch(/^I held a seat on TP208/);
    expect(t.latency_ms).toBe(3200);
  });

  it("accepts plain span arrays with object attributes and error status", () => {
    const t = fromOtelTrace(
      [
        { name: "t", attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "pay" }, status: { code: 2, message: "card declined" } },
        { name: "llm", attributes: { "gen_ai.usage.prompt_tokens": 5, "gen_ai.usage.completion_tokens": 1, "gen_ai.request.model": "x" } },
      ],
      { output: { ok: false } },
    );
    expect(toolCalls(t)[0]).toMatchObject({ name: "pay", error: "card declined" });
    expect(t.events[1]).toMatchObject({ type: "model_call", input_tokens: 5, output_tokens: 1 });
    expect(t.output).toEqual({ ok: false });
  });
});
