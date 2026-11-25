// Reference adapter for LangGraph.js. Not a dependency of Viewport Evals and not run by
// the test suite: copy it into your project and adjust it to your graph.
//
// It turns LangGraph's streamEvents (v2) into a normalized trajectory by listening for
// chat-model and tool events. Event names and payload shapes follow LangChain.js docs;
// check them against the version you use.

/**
 * @param {{ streamEvents: Function }} graph  A compiled LangGraph graph.
 * @param {{ toInput?: (input: import("@viewportai/evals").AgentInput) => unknown,
 *           toOutput?: (finalState: any) => unknown }} [opts]
 * @returns {import("@viewportai/evals").Agent}
 */
export function langgraphAgent(graph, opts = {}) {
  const toInput =
    opts.toInput ?? ((input) => ({ messages: input.messages.map((m) => ({ role: m.role, content: m.content })) }));
  const toOutput = opts.toOutput ?? ((state) => state?.messages?.at(-1)?.content ?? state);

  return {
    async run(input) {
      // Imported lazily so this file has no hard dependency.
      const { Recorder } = await import("@viewportai/evals");
      const rec = new Recorder();
      const toolStarts = new Map();
      const modelStarts = new Map();
      let finalState;

      try {
        const events = graph.streamEvents(toInput(input), { version: "v2", signal: input.signal });
        for await (const ev of events) {
          switch (ev.event) {
            case "on_chat_model_start":
              modelStarts.set(ev.run_id, performance.now());
              break;
            case "on_chat_model_end": {
              const msg = ev.data?.output;
              const usage = msg?.usage_metadata ?? {};
              const started = modelStarts.get(ev.run_id);
              rec.modelCall({
                model:
                  msg?.response_metadata?.model_name ??
                  msg?.response_metadata?.model ??
                  ev.metadata?.ls_model_name ??
                  "unknown",
                input_tokens: usage.input_tokens ?? 0,
                output_tokens: usage.output_tokens ?? 0,
                latency_ms: started ? performance.now() - started : undefined,
              });
              break;
            }
            case "on_tool_start":
              toolStarts.set(ev.run_id, { t0: performance.now(), args: ev.data?.input });
              break;
            case "on_tool_end": {
              const start = toolStarts.get(ev.run_id);
              const out = ev.data?.output;
              rec.toolCall({
                name: ev.name,
                args: start?.args,
                result: out?.content ?? out,
                error: out?.status === "error" ? String(out?.content) : undefined,
                latency_ms: start ? performance.now() - start.t0 : undefined,
              });
              break;
            }
            case "on_tool_error": {
              const start = toolStarts.get(ev.run_id);
              rec.toolCall({ name: ev.name, args: start?.args, error: String(ev.data?.error ?? "tool error") });
              break;
            }
            case "on_chain_end":
              // The outermost chain end carries the final graph state.
              if (!ev.parent_ids?.length) finalState = ev.data?.output;
              break;
          }
        }
        return rec.finish(toOutput(finalState));
      } catch (err) {
        return rec.finish(undefined, err);
      }
    },
  };
}
