import { defineConfig } from "@viewportai/evals";
import { supportAgent } from "./src/agent.js";
import { refundScript } from "./src/model.js";

export default defineConfig({
  // Every YAML case under evals/ runs this. A fresh scripted model per case keeps runs independent.
  evals: { agent: (input) => supportAgent(refundScript().anthropic()).run(input.prompt) },
});
