import { formatStreamOffset } from "./framing.ts";
import type { RetainedStream, StreamWindow } from "./contracts.ts";

/** Rejected offset outside a retained stream's valid range or format. */
export class InvalidStreamOffset extends Error {}

/** Retains JSON frames until the owner drops the handle. Does not persist across process exit. */
export function createMemoryRetainedStream(): RetainedStream {
  const frames: string[] = [];
  let closed = false;
  const changes = new EventTarget();
  const notify = () => changes.dispatchEvent(new Event("change"));
  const head = () => ({ nextOffset: formatStreamOffset(frames.length), closed });
  function snapshot(after: string): StreamWindow {
    const start = after === "-1" ? 0 : after === "now" ? frames.length : Number(after);
    if (
      !Number.isSafeInteger(start) ||
      start < 0 ||
      start > frames.length ||
      (after !== "-1" && after !== "now" && after !== formatStreamOffset(start))
    ) {
      throw new InvalidStreamOffset("Offset outside retained stream");
    }
    return { ...head(), items: frames.slice(start).map((frame) => JSON.parse(frame) as unknown) };
  }
  return {
    writer: {
      append(items) {
        if (closed) {
          throw new Error("Stream is closed");
        }
        const encoded = Array.from(items, (item) => {
          const frame = JSON.stringify(item);
          if (frame === undefined) {
            throw new TypeError("Item has no JSON representation");
          }
          return frame;
        });
        // Serialization may call user-defined toJSON. Check closure again before mutation.
        if (closed) {
          throw new Error("Stream is closed");
        }
        const offsets = encoded.map((frame) => formatStreamOffset(frames.push(frame)));
        if (offsets.length) {
          notify();
        }
        return offsets;
      },
      close() {
        if (!closed) {
          closed = true;
          notify();
        }
      },
    },
    reader: {
      head,
      snapshot,
      async read(after, signal) {
        signal.throwIfAborted();
        const current = snapshot(after);
        if (closed || current.items.length) {
          return current;
        }
        await new Promise<void>((resolve, reject) => {
          const finish = () => {
            changes.removeEventListener("change", finish);
            signal.removeEventListener("abort", finish);
            if (signal.aborted) {
              reject(signal.reason);
            } else {
              resolve();
            }
          };
          changes.addEventListener("change", finish);
          signal.addEventListener("abort", finish);
        });
        return snapshot(current.nextOffset);
      },
    },
  };
}
