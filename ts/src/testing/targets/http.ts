/**
 * HTTP fakes of the Anthropic Messages API and the OpenAI Chat Completions and Responses APIs, driven by a
 * Script. They speak the wire format, so the real SDKs (and anything built on them) run unchanged: pass the fetch
 * to the client (`new Anthropic({ fetch })`) or serve it from a local server (`.claudeAgentSdk()`).
 */
import type { ResolvedTurn, Script, ScriptRequest } from "../script.js";

type Json = Record<string, unknown>;
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const encoder = new TextEncoder();

function sse(events: Array<{ event?: string; data: unknown }>, done = false): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const e of events) {
        const head = e.event ? `event: ${e.event}\n` : "";
        controller.enqueue(encoder.encode(`${head}data: ${JSON.stringify(e.data)}\n\n`));
      }
      if (done) controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const toolNames = (tools: unknown): string[] =>
  Array.isArray(tools)
    ? tools.map((t) => {
        const o = (t ?? {}) as Json;
        return String(o.name ?? (o.function as Json | undefined)?.name ?? o.type ?? "");
      })
    : [];

const argsText = (c: ResolvedTurn["calls"][number]): string => c.raw ?? JSON.stringify(c.args);

// ---------------------------------------------------------------- Anthropic Messages

function anthropicUsage(t: ResolvedTurn): Json {
  const read = t.usage.cache_read_tokens ?? 0;
  const write = t.usage.cache_write_tokens ?? 0;
  return {
    input_tokens: t.usage.input_tokens - read - write,
    output_tokens: t.usage.output_tokens,
    cache_read_input_tokens: read,
    cache_creation_input_tokens: write,
  };
}

function anthropicContent(t: ResolvedTurn): Json[] {
  const blocks: Json[] = [];
  if (t.text) blocks.push({ type: "text", text: t.text });
  for (const c of t.calls) blocks.push({ type: "tool_use", id: c.id, name: c.name, input: c.raw ?? c.args });
  return blocks;
}

/** A full Anthropic `Message` for a served turn. */
export function anthropicMessage(t: ResolvedTurn): Json {
  return {
    id: t.responseId,
    type: "message",
    role: "assistant",
    model: t.model,
    content: anthropicContent(t),
    stop_reason: t.calls.length ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: anthropicUsage(t),
  };
}

function anthropicStream(t: ResolvedTurn): Response {
  const usage = anthropicUsage(t);
  const events: Array<{ event: string; data: unknown }> = [
    {
      event: "message_start",
      data: {
        type: "message_start",
        message: { ...anthropicMessage(t), content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } },
      },
    },
  ];
  let index = 0;
  if (t.text) {
    events.push(
      {
        event: "content_block_start",
        data: { type: "content_block_start", index, content_block: { type: "text", text: "" } },
      },
      {
        event: "content_block_delta",
        data: { type: "content_block_delta", index, delta: { type: "text_delta", text: t.text } },
      },
      { event: "content_block_stop", data: { type: "content_block_stop", index } },
    );
    index++;
  }
  for (const c of t.calls) {
    events.push(
      {
        event: "content_block_start",
        data: {
          type: "content_block_start",
          index,
          content_block: { type: "tool_use", id: c.id, name: c.name, input: {} },
        },
      },
      {
        event: "content_block_delta",
        data: { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: argsText(c) } },
      },
      { event: "content_block_stop", data: { type: "content_block_stop", index } },
    );
    index++;
  }
  events.push(
    {
      event: "message_delta",
      data: {
        type: "message_delta",
        delta: { stop_reason: t.calls.length ? "tool_use" : "end_turn", stop_sequence: null },
        usage: { output_tokens: t.usage.output_tokens },
      },
    },
    { event: "message_stop", data: { type: "message_stop" } },
  );
  return sse(events);
}

// ---------------------------------------------------------------- OpenAI Chat Completions

function chatUsage(t: ResolvedTurn): Json {
  return {
    prompt_tokens: t.usage.input_tokens,
    completion_tokens: t.usage.output_tokens,
    total_tokens: t.usage.input_tokens + t.usage.output_tokens,
    prompt_tokens_details: { cached_tokens: t.usage.cache_read_tokens ?? 0 },
  };
}

const chatToolCalls = (t: ResolvedTurn): Json[] =>
  t.calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: argsText(c) } }));

/** A full `chat.completion` for a served turn. */
export function chatCompletion(t: ResolvedTurn): Json {
  const message: Json = { role: "assistant", content: t.text || null, refusal: null };
  if (t.calls.length) message.tool_calls = chatToolCalls(t);
  return {
    id: t.responseId,
    object: "chat.completion",
    created: 0,
    model: t.model,
    choices: [{ index: 0, message, finish_reason: t.finishReason, logprobs: null }],
    usage: chatUsage(t),
  };
}

function chatStream(t: ResolvedTurn, includeUsage: boolean): Response {
  const base = { id: t.responseId, object: "chat.completion.chunk", created: 0, model: t.model };
  const chunk = (delta: Json, finish: string | null = null): { data: unknown } => ({
    data: { ...base, choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }] },
  });
  const events = [chunk({ role: "assistant", content: "" })];
  if (t.text) events.push(chunk({ content: t.text }));
  t.calls.forEach((c, index) => {
    events.push(
      chunk({ tool_calls: [{ index, id: c.id, type: "function", function: { name: c.name, arguments: "" } }] }),
    );
    events.push(chunk({ tool_calls: [{ index, function: { arguments: argsText(c) } }] }));
  });
  events.push(chunk({}, t.finishReason));
  if (includeUsage) events.push({ data: { ...base, choices: [], usage: chatUsage(t) } });
  return sse(events, true);
}

// ---------------------------------------------------------------- OpenAI Responses

function responsesOutput(t: ResolvedTurn): Json[] {
  const out: Json[] = [];
  if (t.text) {
    out.push({
      type: "message",
      id: `msg_${t.responseId}`,
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: t.text, annotations: [] }],
    });
  }
  t.calls.forEach((c, k) =>
    out.push({
      type: "function_call",
      id: `fc_${t.responseId}_${k + 1}`,
      call_id: c.id,
      name: c.name,
      arguments: argsText(c),
      status: "completed",
    }),
  );
  return out;
}

/** A full Responses API `response` for a served turn. */
export function openaiResponse(t: ResolvedTurn, status = "completed"): Json {
  return {
    id: t.responseId,
    object: "response",
    created_at: 0,
    model: t.model,
    status,
    output: status === "completed" ? responsesOutput(t) : [],
    parallel_tool_calls: true,
    tool_choice: "auto",
    tools: [],
    incomplete_details: null,
    error: null,
    usage: {
      input_tokens: t.usage.input_tokens,
      output_tokens: t.usage.output_tokens,
      total_tokens: t.usage.input_tokens + t.usage.output_tokens,
      input_tokens_details: { cached_tokens: t.usage.cache_read_tokens ?? 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
  };
}

function responsesStream(t: ResolvedTurn): Response {
  let seq = 0;
  const ev = (type: string, fields: Json): { event: string; data: unknown } => ({
    event: type,
    data: { type, sequence_number: seq++, ...fields },
  });
  const events = [ev("response.created", { response: openaiResponse(t, "in_progress") })];
  responsesOutput(t).forEach((item, output_index) => {
    const pending =
      item.type === "message" ? { ...item, status: "in_progress", content: [] } : { ...item, arguments: "" };
    events.push(ev("response.output_item.added", { output_index, item: pending }));
    if (item.type === "message") {
      const text = String(((item.content as Json[])[0] as Json).text);
      const at = { output_index, item_id: item.id, content_index: 0 };
      events.push(
        ev("response.content_part.added", { ...at, part: { type: "output_text", text: "", annotations: [] } }),
        ev("response.output_text.delta", { ...at, delta: text }),
        ev("response.output_text.done", { ...at, text }),
        ev("response.content_part.done", { ...at, part: { type: "output_text", text, annotations: [] } }),
      );
    } else {
      events.push(
        ev("response.function_call_arguments.delta", { output_index, item_id: item.id, delta: item.arguments }),
        ev("response.function_call_arguments.done", { output_index, item_id: item.id, arguments: item.arguments }),
      );
    }
    events.push(ev("response.output_item.done", { output_index, item }));
  });
  events.push(ev("response.completed", { response: openaiResponse(t) }));
  return sse(events);
}

// ---------------------------------------------------------------- the fetch

/**
 * A `fetch` that serves the script as the Anthropic and OpenAI HTTP APIs: `POST .../messages`,
 * `.../chat/completions` and `.../responses`. Anything else is a 404 naming the path.
 */
export function scriptFetch(script: Script): FetchLike {
  return async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    const body = (await request.json().catch(() => ({}))) as Json;
    const stream = body.stream === true;
    const req = (messages: unknown): ScriptRequest => ({
      messages: Array.isArray(messages) ? messages : messages === undefined ? [] : [messages],
      tools: toolNames(body.tools),
      ...(typeof body.model === "string" ? { model: body.model } : {}),
      raw: body,
    });
    try {
      if (path.endsWith("/messages")) {
        const t = script.next(req(body.messages));
        return stream ? anthropicStream(t) : json(anthropicMessage(t));
      }
      if (path.endsWith("/chat/completions")) {
        const t = script.next(req(body.messages));
        const includeUsage = ((body.stream_options ?? {}) as Json).include_usage === true;
        return stream ? chatStream(t, includeUsage) : json(chatCompletion(t));
      }
      if (path.endsWith("/responses")) {
        const t = script.next(req(body.input));
        return stream ? responsesStream(t) : json(openaiResponse(t));
      }
    } catch (err) {
      // Surface script exhaustion as an API error the SDK raises, with the reason in the message.
      const message = err instanceof Error ? err.message : String(err);
      return json({ type: "error", error: { type: "invalid_request_error", message } }, 400);
    }
    return json({ type: "error", error: { type: "not_found_error", message: `fake: no route for ${path}` } }, 404);
  };
}
