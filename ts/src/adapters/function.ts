import type { Agent, AgentInput } from "../agent.js";
import { Recorder } from "../recorder.js";

/**
 * The generic adapter. You supply an async function that runs your agent and returns its
 * final output. Use the recorder to report model calls and to wrap tools.
 *
 *   const agent = fromFunction(async (input, rec) => {
 *     const search = rec.tool("search", mySearch);
 *     ...
 *     rec.modelCall({ model: "my-model", input_tokens: 120, output_tokens: 40 });
 *     return finalAnswer;
 *   });
 */
export function fromFunction(fn: (input: AgentInput, rec: Recorder) => Promise<unknown> | unknown): Agent {
  return {
    async run(input) {
      const rec = new Recorder();
      try {
        const output = await fn(input, rec);
        return rec.finish(output);
      } catch (err) {
        return rec.finish(undefined, err);
      }
    },
  };
}
