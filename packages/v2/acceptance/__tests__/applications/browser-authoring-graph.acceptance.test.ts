import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { expect, it } from "vitest";

it("loads the infrastructure entry without model providers, workers or agent execution", async () => {
  const root = fileURLToPath(new URL("../../../../../", import.meta.url));
  const bundle = await build({
    absWorkingDir: root,
    stdin: {
      contents: 'export { configureFramework } from "@sweatpan.ts/agent/infrastructure";',
      resolveDir: fileURLToPath(new URL("../../", import.meta.url)),
      loader: "ts",
    },
    conditions: ["development"],
    platform: "node",
    format: "esm",
    bundle: true,
    write: false,
    metafile: true,
  });
  expect(
    Object.keys(bundle.metafile.inputs).filter((path) =>
      /packages\/v2\/(providers-pi-ai|execution-worker)\/|agent\/src\/(chat-app|chat-program|define-agent)\.ts/.test(
        path,
      ),
    ),
  ).toEqual([]);
});

it("bundles the browser tool registration and session hook without the server execution graph", async () => {
  const root = fileURLToPath(new URL("../../../../../", import.meta.url));
  const bundle = await build({
    absWorkingDir: root,
    entryPoints: ["apps/yo-chat-v2/src/ttt/ttt-ui.tsx", "packages/v2/react-chat/src/use-chat.ts"],
    conditions: ["development"],
    platform: "browser",
    format: "esm",
    bundle: true,
    write: false,
    metafile: true,
    outdir: "out",
    // Styling is compiled by the app build. Keep Sweatpants imports fully resolved here.
    external: ["@astryxdesign/*", "@stylexjs/*"],
  });
  const inputs = Object.keys(bundle.metafile.inputs);
  expect(inputs).toContain("apps/yo-chat-v2/src/ttt/contracts.ts");
  expect(
    inputs.filter((path) =>
      /apps\/yo-chat-v2\/src\/(tools|server)\/|packages\/v2\/(providers-pi-ai|storage-sqlite|execution-worker|durable|hosting|execution)\/|packages\/v2\/tools\/src\/(host|session|acquisition|internal|invocation|middleware)\.ts/.test(
        path,
      ),
    ),
  ).toEqual([]);
});
