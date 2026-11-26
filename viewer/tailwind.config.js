import preset from "./src/ui/tailwind-preset.js";

/** The standalone app's Tailwind build. Hosts embedding the library add dist/**\/*.js to their own content. */
/** @type {import('tailwindcss').Config} */
export default {
  presets: [preset],
  // Globs relative to this file (POSIX on every OS), whatever directory the build runs from.
  content: { relative: true, files: ["./src/**/*.{ts,tsx}", "./app/**/*.{ts,tsx,html}"] },
};
