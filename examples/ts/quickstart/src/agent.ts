import type Anthropic from "@anthropic-ai/sdk";
import { type Tool, WorldError } from "@viewportai/evals";
import { wrap } from "@viewportai/evals/anthropic";

/** A tool-use loop on the Messages API. `wrap` makes every model call visible to Viewport; world tools record theirs. */
export function supportAgent(client: Anthropic, tools: readonly Tool[]) {
  const model = wrap(client);
  const specs = tools.map(({ name, description, input_schema }) => ({ name, description, input_schema }));
  return {
    async run(prompt: string): Promise<string> {
      const messages: Anthropic.MessageParam[] = [{ role: "user", content: prompt }];
      for (;;) {
        const msg = await model.messages.create({
          model: "claude-sonnet-4-6",
          max_tokens: 1024,
          messages,
          tools: specs as Anthropic.Tool[],
        });
        messages.push({ role: "assistant", content: msg.content });
        const uses = msg.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
        if (uses.length === 0) return msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
        const results: Anthropic.ToolResultBlockParam[] = [];
        for (const u of uses) {
          try {
            const out = await tools.find((t) => t.name === u.name)?.execute(u.input, { callId: u.id });
            results.push({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify(out) });
          } catch (err) {
            if (!(err instanceof WorldError)) throw err; // a bug fails the test; a domain error goes to the model
            results.push({ type: "tool_result", tool_use_id: u.id, content: err.message, is_error: true });
          }
        }
        messages.push({ role: "user", content: results });
      }
    },
  };
}
