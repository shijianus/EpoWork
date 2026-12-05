import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "local-development-csp",
      apply: "serve",
      transformIndexHtml(html, context) {
        const port = context.server?.config.server.port ?? 5173;
        return html.replace(
          "connect-src 'none'",
          `connect-src 'self' ws://localhost:${port} ws://127.0.0.1:${port}`,
        );
      },
    },
  ],
  build: {
    outDir: "dist/renderer",
    emptyOutDir: true,
  },
});
