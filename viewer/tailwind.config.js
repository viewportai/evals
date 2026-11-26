import preset from "./src/ui/tailwind-preset.js";

const here = new URL(".", import.meta.url).pathname;

/** The standalone app's Tailwind build. Hosts embedding the library add dist/**\/*.js to their own content. */
/** @type {import('tailwindcss').Config} */
export default {
  presets: [preset],
  content: [`${here}src/**/*.{ts,tsx}`, `${here}app/**/*.{ts,tsx,html}`],
};
