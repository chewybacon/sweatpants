import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import { build as viteBuild, type Rollup } from "vite";
import { expect, it } from "vitest";
import { sweatpants } from "@sweatpan.ts/vite";

it("loads the infrastructure entry without model providers, workers or agent execution", async () => {
  const root = fileURLToPath(new URL("../../../../../", import.meta.url));
  const bundle = await esbuild({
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

it("bundles browser tool UIs with @sweatpan.ts/vite without server bodies or execution packages", async () => {
  const root = fileURLToPath(new URL("../../../../../", import.meta.url));
  const result = (await viteBuild({
    root,
    logLevel: "silent",
    plugins: [sweatpants()],
    resolve: { conditions: ["development"] },
    build: {
      write: false,
      minify: false,
      rollupOptions: {
        input: {
          ttt: fileURLToPath(
            new URL("../../../../../apps/yo-chat-v2/src/ttt/ttt-ui.tsx", import.meta.url),
          ),
          cards: fileURLToPath(
            new URL("../../../../../apps/yo-chat-v2/src/cards/card-ui.tsx", import.meta.url),
          ),
          flights: fileURLToPath(
            new URL("../../../../../apps/yo-chat-v2/src/flights/flight-ui.tsx", import.meta.url),
          ),
          dice: fileURLToPath(
            new URL("../../../../../apps/yo-chat-v2/src/dice/dice-ui.tsx", import.meta.url),
          ),
          useChat: fileURLToPath(new URL("../../../react-chat/src/use-chat.ts", import.meta.url)),
        },
        external: ["react", "react/jsx-runtime", /^@astryxdesign\//, /^@stylexjs\//],
      },
    },
  })) as Rollup.RollupOutput;

  const chunks = result.output.filter((item): item is Rollup.OutputChunk => item.type === "chunk");
  const moduleIds = chunks.flatMap((chunk) => Object.keys(chunk.modules));
  const emitted = chunks.map((chunk) => chunk.code).join("\n");

  expect(moduleIds.some((id) => id.endsWith("apps/yo-chat-v2/src/tools/play-ttt.ts"))).toBe(true);
  expect(moduleIds.some((id) => id.endsWith("apps/yo-chat-v2/src/tools/pick-card.ts"))).toBe(true);
  expect(moduleIds.some((id) => id.endsWith("apps/yo-chat-v2/src/tools/book-flight.ts"))).toBe(
    true,
  );
  expect(moduleIds.some((id) => id.endsWith("apps/yo-chat-v2/src/tools/skill-check.ts"))).toBe(
    true,
  );
  expect(
    moduleIds.filter((path) =>
      /apps\/yo-chat-v2\/src\/server\/|packages\/v2\/(providers-pi-ai|storage-sqlite|execution-worker|durable|hosting|execution|agent)\/|packages\/v2\/tools\/src\/(host|session|acquisition|internal|invocation|middleware|define-tool|sampling)\.ts/.test(
        path,
      ),
    ),
  ).toEqual([]);
  expect(emitted).not.toMatch(
    /Pick one of these|Give one brief travel tip|classifyRoll|ctx\.call|ctx\.ask|ctx\.sample|Tool body requires Guest/,
  );
});
