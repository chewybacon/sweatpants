import { Worker, MessagePort, MessageChannel, workerData } from "node:worker_threads";
import { deserialize, serialize } from "node:v8";
import type { GuestPlacement, ProgramInvocation } from "@sweatpan.ts/execution";
import type { Runtime } from "@sweatpan.ts/runtime";
import type { GuestWorkerOptions } from "./contracts.ts";
import { createWorkerExecution } from "./execution.ts";
import { serveGuestWorker } from "./serve.ts";

const codec = { encode: serialize, decode: (bytes: Uint8Array) => deserialize(bytes) as unknown };

/** Each acquisition opens a dedicated Node thread. Closing the guest joins termination.
 * The worker entry is trusted app code, not a sandbox. No journal or provider crosses the port. */
export function createNodeWorkerPlacement<Y>(runtime: Runtime<Y>, entry: URL): GuestPlacement<Y> {
  return {
    *acquire<R, Q>(invocation: ProgramInvocation) {
      const execution = createWorkerExecution<R, Q, Y, unknown, string>(runtime, {
        invocation,
        *open() {
          const { port1, port2 } = new MessageChannel();
          const incarnation = crypto.randomUUID();
          const failure = new AbortController();
          let worker: Worker;
          try {
            worker = new Worker(entry, {
              workerData: { port: port2, incarnation },
              transferList: [port2],
            });
          } catch (error) {
            port1.close();
            port2.close();
            throw error;
          }
          worker.on("error", (error) => failure.abort(error));
          worker.once("exit", (code) => failure.abort(new Error(`Guest worker exited (${code})`)));
          let stopping: Promise<void> | undefined;
          const terminate = () =>
            (stopping ??= (async () => {
              failure.abort(new Error("Guest disposed"));
              port1.close();
              await worker.terminate();
            })());
          yield* runtime.composition.ensure(() => runtime.fromPromise(terminate));
          return { incarnation, port: port1, codec, failure: failure.signal, terminate };
        },
      });
      return yield* execution.acquire();
    },
  };
}

/** Serve the program catalog in the worker started by createNodeWorkerPlacement. */
export function serveNodeGuestWorker<R, Q, Y>(
  runtime: Runtime<Y>,
  resolve: NonNullable<GuestWorkerOptions<R, Q, Y, unknown, string>["resolve"]>,
): Promise<void> {
  const data: unknown = workerData;
  if (
    !data ||
    typeof data !== "object" ||
    !("port" in data) ||
    !(data.port instanceof MessagePort) ||
    !("incarnation" in data) ||
    typeof data.incarnation !== "string"
  ) {
    throw new Error("Missing Node guest endpoint");
  }
  const { port, incarnation } = data;
  return runtime.start(() => serveGuestWorker(runtime, { port, incarnation, codec, resolve }))
    .result;
}
