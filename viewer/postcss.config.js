import { fileURLToPath } from "node:url";

export default {
  plugins: {
    // fileURLToPath, not URL.pathname: on Windows the pathname is /D:/..., which is not a file path.
    tailwindcss: { config: fileURLToPath(new URL("./tailwind.config.js", import.meta.url)) },
    autoprefixer: {},
  },
};
