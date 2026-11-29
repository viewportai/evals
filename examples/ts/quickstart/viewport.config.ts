import { defineConfig } from "@viewportai/evals";
import { supportAgent } from "./src/agent.js";
import { refundScript } from "./src/model.js";
import { shop } from "./src/shop.js";

export default defineConfig({
  evals: {
    // A case that declares `world: { shop: ... }` gets a fresh shop per run, as input.worlds.shop.
    worlds: { shop },
    // Every YAML case under evals/ runs this. A fresh scripted model per case keeps runs independent.
    agent: (input) => supportAgent(refundScript().anthropic(), input.worlds.shop?.tools ?? []).run(input.prompt),
  },
});
