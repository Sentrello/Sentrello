import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * Builds this module's screens into a single file the host can serve.
 *
 * IIFE, not ESM: the script is injected with a plain `<script>` tag, which
 * works without import maps or a module graph on the customer's instance.
 *
 * React, its JSX runtime and the query client are left out and taken from
 * `window.__sentrello`, which the Core SPA publishes before loading any module
 * script. A second copy of React on the page makes every hook throw, so these
 * externals are not an optimisation — they are the thing that makes this work.
 */
export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    lib: {
      entry: "ui/src/index.tsx",
      formats: ["iife"],
      name: "SentrelloProAccountingUI",
      fileName: () => "index.js",
      // sits beside the script; the host serves it as /modules/<id>/ui.css
      cssFileName: "index",
    },
    outDir: "ui",
    emptyOutDir: false,
    rollupOptions: {
      external: ["react", "react/jsx-runtime", "@tanstack/react-query"],
      output: {
        globals: {
          react: "window.__sentrello.react",
          "react/jsx-runtime": "window.__sentrello.jsxRuntime",
          "@tanstack/react-query": "window.__sentrello.reactQuery",
        },
      },
    },
  },
});
