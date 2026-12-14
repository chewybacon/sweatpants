import { unplugin as stylex } from "@stylexjs/unplugin";
import { defineConfig } from "vitest/config";

// Vitest has no HTTP server to close the StyleX HMR interval. Keep the
// transforms but leave the dev-server hook to the actual application builds.
const { configureServer: _hmr, ...stylexTransforms } = stylex.vite({ useCSSLayers: true });

export default defineConfig({
  plugins: [stylexTransforms],
  resolve: { conditions: ["development"] },
  test: {
    projects: [
      {
        extends: true,
        test: { name: "node", include: ["__tests__/**/*.acceptance.test.ts"], environment: "node" },
      },
      {
        extends: true,
        test: {
          name: "dom",
          include: ["__tests__/**/*.acceptance.test.tsx"],
          environment: "./jsdom-with-node-runtime.ts",
        },
      },
    ],
    maxWorkers: 1,
    minWorkers: 1,
    bail: 1,
    retry: 0,
    testTimeout: 30_000,
  },
});
