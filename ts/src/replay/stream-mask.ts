/**
 * Masking for a stored SSE stream. A provider streams text and tool arguments as small deltas, so a credential the
 * model repeats (say, after a prompt injection) can arrive in 4-character pieces that no single event's `data`
 * matches. Before the per-event masking, the deltas of each content block are joined; when the joined text holds a
 * credential, that block is stored merged: its first delta carries the whole masked text and the later deltas are
 * emptied, so no event, alone or joined, holds the secret, and replay still serves a stream the SDKs accept. The
 * Python twin is `_replay/stream_mask.py`; spec/conformance/replay/storage.yaml pins both.
 *
 * Content blocks:
 * - Anthropic Messages: `content_block_delta` per `index`, its `text`, `partial_json` or `thinking`.
 * - OpenAI Chat Completions: per choice, `delta.content`, `delta.refusal`, `delta.reasoning_content`, and
 *   `delta.tool_calls[].function.arguments` per tool call `index`.
 * - OpenAI Responses: every `response.*.delta` event with a string `delta`, per event type, item and part.
 */

import type { JsonValue } from "./key.js";
import { stableJson } from "./key.js";
import { maskSecrets } from "./normalize.js";
import type { SseEvent } from "./types.js";

type Obj = { [key: string]: JsonValue };

interface Piece {
  /** Index of the event that holds this piece. */
  event: number;
  holder: Obj;
  field: string;
  /** Drops per-token copies of the text (logprobs) from a rewritten event. */
  scrub: () => void;
}

const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const part = (v: JsonValue | undefined): string => (typeof v === "number" || typeof v === "string" ? String(v) : "");
const noop = (): void => {};

/** Every text piece in one parsed event, with the content block it belongs to. */
function collect(event: Obj, push: (block: string, holder: Obj, field: string, scrub: () => void) => void): void {
  const type = event.type;
  if (type === "content_block_delta" && isObj(event.delta)) {
    const delta = event.delta;
    for (const field of ["text", "partial_json", "thinking"]) {
      if (typeof delta[field] === "string") push(`anthropic:${part(event.index)}:${field}`, delta, field, noop);
    }
    return;
  }
  if (typeof type === "string" && type.endsWith(".delta") && typeof event.delta === "string") {
    const block = [type, event.item_id, event.output_index, event.content_index, event.summary_index].map(part);
    const scrub = (): void => {
      if (Array.isArray(event.logprobs)) event.logprobs = [];
    };
    push(`responses:${block.join(":")}`, event, "delta", scrub);
    return;
  }
  if (!Array.isArray(event.choices)) return;
  for (const choice of event.choices) {
    if (!isObj(choice) || !isObj(choice.delta)) continue;
    const delta = choice.delta;
    const index = part(choice.index);
    const scrub = (): void => {
      if (isObj(choice.logprobs)) choice.logprobs = null;
    };
    for (const field of ["content", "refusal", "reasoning_content"]) {
      if (typeof delta[field] === "string") push(`chat:${index}:${field}`, delta, field, scrub);
    }
    if (!Array.isArray(delta.tool_calls)) continue;
    for (const call of delta.tool_calls) {
      if (isObj(call) && isObj(call.function) && typeof call.function.arguments === "string") {
        push(`chat:${index}:tool:${part(call.index)}`, call.function, "arguments", scrub);
      }
    }
  }
}

/** The events of a stored stream, masked per content block and then per event. The input is not mutated. */
export function maskStreamEvents(events: readonly SseEvent[]): SseEvent[] {
  const parsed = events.map((e): Obj | undefined => {
    if (e.data === undefined) return undefined;
    try {
      const value = JSON.parse(e.data) as JsonValue;
      return isObj(value) ? value : undefined;
    } catch {
      return undefined;
    }
  });
  const blocks = new Map<string, Piece[]>();
  parsed.forEach((event, index) => {
    if (event === undefined) return;
    collect(event, (block, holder, field, scrub) => {
      const pieces = blocks.get(block) ?? [];
      pieces.push({ event: index, holder, field, scrub });
      blocks.set(block, pieces);
    });
  });
  const rewritten = new Set<number>();
  for (const pieces of blocks.values()) {
    const joined = pieces.map((p) => p.holder[p.field] as string).join("");
    const masked = maskSecrets(joined);
    if (masked === joined) continue;
    pieces.forEach((p, i) => {
      p.holder[p.field] = i === 0 ? masked : "";
      p.scrub();
      rewritten.add(p.event);
    });
  }
  return events.map((e, i) => {
    const data = rewritten.has(i) ? stableJson(parsed[i]) : e.data;
    return data === undefined ? { ...e } : { ...e, data: maskSecrets(data) };
  });
}
