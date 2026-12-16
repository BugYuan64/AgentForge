import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const studioDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(studioDir, "..");

export default defineConfig({
  root: studioDir,
  plugins: [react()],
  resolve: {
    alias: {
      "@video": path.resolve(repoRoot, "video"),
    },
  },
  server: {
    port: 5173,
    strictPort: false,
    proxy: {
      "/api": "http://127.0.0.1:4173",
      "/media": "http://127.0.0.1:4173",
    },
  },
  build: {
    outDir: path.resolve(studioDir, "dist"),
    emptyOutDir: true,
  },
});
