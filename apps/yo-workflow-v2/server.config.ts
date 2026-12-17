import { defineConfig } from "vite";
import { toolContracts } from "@sweatpan.ts/codemode/build";

export default defineConfig({
  plugins: [toolContracts()],
  ssr: { external: true },
  build: { ssr: "src/serve.ts", outDir: "server-dist", target: "node24" },
});
