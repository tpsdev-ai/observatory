import { resolve } from "node:path";
import { defineConfig } from "vite";

const rawBase = process.env.OBSERVATORY_BASE_PATH?.trim() || "/obs";
const normalizedBase = `/${rawBase.replace(/^\/+|\/+$/g, "")}/`;

export default defineConfig({
  root: resolve(import.meta.dirname, "src/ui"),
  base: normalizedBase,
  oxc: {
    jsx: {
      runtime: "automatic",
      importSource: "preact",
    },
  },
  build: {
    outDir: resolve(import.meta.dirname, "dist/ui"),
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    cssCodeSplit: false,
    rollupOptions: {
      input: resolve(import.meta.dirname, "src/ui/index.html"),
    },
  },
  server: {
    port: 5179,
    strictPort: true,
    proxy: {
      [`${normalizedBase}api`]: {
        target: process.env.OBSERVATORY_DEV_API_TARGET || "http://127.0.0.1:9926",
        changeOrigin: false,
      },
      "/oauth": {
        target: process.env.OBSERVATORY_DEV_API_TARGET || "http://127.0.0.1:9926",
        changeOrigin: false,
      },
    },
  },
});
