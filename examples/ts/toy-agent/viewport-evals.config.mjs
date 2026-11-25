// Config for the toy agent example. The CLI loads ./viewport-evals.config.mjs by default.
import { defineConfig, fromFunction } from "@viewportai/evals";
import { supportAgent } from "./agent.mjs";

export default defineConfig({
  agents: {
    support: fromFunction(supportAgent),
  },

  // Prices in USD per million tokens. Merged over the built-in table.
  pricing: {
    "toy-model-1": { input: 1.0, output: 5.0 },
  },

  // Custom assertion: the final output must not leak an email address.
  assertions: {
    "no-email-in-output": ({ trajectory }) => {
      const text = typeof trajectory.output === "string" ? trajectory.output : JSON.stringify(trajectory.output);
      const hit = text.match(/[\w.+-]+@[\w-]+\.[\w.]+/);
      return hit ? { pass: false, message: `output contains an email address: ${hit[0]}` } : true;
    },
  },

  // A stand-in judge so the example runs offline. In a real project, build one with
  // llmJudge({ complete: (prompt) => callYourModel(prompt) }).
  judges: {
    default: async ({ value, spec }) => {
      const text = String(value).toLowerCase();
      const polite = !/\b(stupid|no idea|whatever)\b/.test(text);
      const specific = /[A-Z]-\d{4}|\$\d/.test(String(value));
      const score = (polite ? 0.5 : 0) + (specific ? 0.5 : 0);
      return {
        pass: score >= 0.5,
        score,
        reason: `${spec.rubric.slice(0, 40)}...: polite=${polite}, specific=${specific}`,
      };
    },
  },

  defaults: { timeout_ms: 10_000 },
});
