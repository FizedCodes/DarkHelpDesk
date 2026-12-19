import path from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.join(rootDir, "client"),
  plugins: [react(), tailwindcss()],
  build: {
    outDir: path.join(rootDir, "dist/client"),
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:3844",
        ws: true,
      },
      "/ws": {
        target: "ws://127.0.0.1:3844",
        ws: true,
      },
    },
  },
});
