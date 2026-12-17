import { sweatpants } from "@sweatpan.ts/vite";
import { unplugin as stylex } from "@stylexjs/unplugin";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [sweatpants(), stylex.vite({ useCSSLayers: true }), react()],
  // The dependency scanner sees tool imports before the client transform strips them.
  optimizeDeps: {
    noDiscovery: true,
    include: [
      "react",
      "react/jsx-runtime",
      "react/jsx-dev-runtime",
      "react-dom/client",
      "@stylexjs/stylex",
      "@astryxdesign/core",
    ],
  },
  server: {
    fs: {
      deny: [
        ".env",
        ".env.*",
        "*.{crt,pem}",
        "**/.git/**",
        "**/*.sqlite*",
        "**/server/**",
        "**/server.ts",
        "**/start.ts",
        "**/development.ts",
        "**/serve.ts",
        "**/http.ts",
        "**/server-dist/**",
      ],
    },
  },
});
