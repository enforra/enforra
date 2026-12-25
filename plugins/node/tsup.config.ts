import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/langchain.ts", "src/openai-agents.ts"],
  format: ["esm", "cjs"],
  target: "node20",
  clean: true,
  dts: true,
  splitting: true // one copy of the core, so that `instanceof Blocked` works across the entries
});
