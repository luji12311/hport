import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vite";

const rendererRoot = fileURLToPath(new URL("./src/fallback", import.meta.url));

export default defineConfig({
  root: rendererRoot,
  base: "./",
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
  },
  build: {
    outDir: fileURLToPath(new URL("./dist/fallback", import.meta.url)),
    emptyOutDir: true,
    target: "chrome138",
    sourcemap: false,
  },
});
