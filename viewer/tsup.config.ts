import { defineConfig } from "tsup";

// The component library. Not minified on purpose: hosts run Tailwind over dist/**/*.js, so every class name must
// survive as a literal string.
export default defineConfig({
  entry: { index: "src/index.ts" },
  format: ["esm"],
  dts: true,
  clean: false,
  target: "es2022",
  sourcemap: true,
  splitting: false,
  minify: false,
  outDir: "dist",
  external: ["react", "react-dom", "react/jsx-runtime", "@remixicon/react", "clsx", "tailwind-merge"],
});
