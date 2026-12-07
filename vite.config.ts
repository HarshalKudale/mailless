import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// The dashboard SPA is built to ./dist and served by Workers Static Assets.
// During `npm run dev`, API calls are proxied to `wrangler dev` on :8787.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@shared": path.resolve(__dirname, "./shared"),
    },
  },
  build: { outDir: "dist", emptyOutDir: true },
  server: {
    port: 5173,
    proxy: {
      // The Worker rejects state-changing admin requests whose Origin isn't its own (CSRF defence). Behind this
      // proxy the browser's Origin is :5173, so present the request as coming from the Worker's own origin.
      "/api": {
        target: "http://localhost:8787",
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on("proxyReq", (proxyReq, req) => {
            // Only the dashboard's own origin is translated; any other Origin is passed through and still blocked.
            if (req.headers.origin === `http://${req.headers.host}`) proxyReq.setHeader("origin", "http://localhost:8787");
          });
        },
      },
      "/v1": "http://localhost:8787",
    },
  },
});
