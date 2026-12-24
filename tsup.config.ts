import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    sdk: "src/sdk.ts",
    compactor: "src/compactor.ts",
    budget: "src/context-budget.ts",
    guard: "src/prompt-guard.ts",
    bm25: "src/bm25.ts",
    harness: "src/harness.ts",
    interceptor: "src/interceptor.ts",
    cache: "src/prompt-cache-stack.ts",
    wrap: "src/wrap.ts",
    finops: "src/finops-exporter.ts",
    cli: "src/cli.ts",
  },
  format: ["esm"],
  dts: true,
  clean: true,
  sourcemap: true,
  target: "es2022",
  minify: false,
  splitting: true,
  external: ["@xenova/transformers", "node:sqlite"],
});
