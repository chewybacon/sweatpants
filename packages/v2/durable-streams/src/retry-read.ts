import type { ReadStreamWindow } from "./contracts.ts";

/** Internal delivery failure; protocol errors are not retryable. */
export class InterruptedRead extends Error {
  readonly retryAfter: number;
  constructor(retryAfter: number, cause: unknown) {
    super("Stream window interrupted", { cause });
    this.retryAfter = retryAfter;
  }
}
function delay(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

/** Decorate one window read. Retry only interrupted deliveries, from the same offset. */
export function retryInterruptedReads(read: ReadStreamWindow): ReadStreamWindow {
  return async (resource, after, signal) => {
    for (let failures = 0; ; failures++) {
      try {
        return await read(resource, after, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (
          !(error instanceof InterruptedRead) ||
          failures >= 5 ||
          error.retryAfter > 60_000 ||
          after === "now"
        ) {
          throw error;
        }
        await delay(Math.max(error.retryAfter, Math.random() * 500 * 2 ** failures), signal);
      }
    }
  };
}
