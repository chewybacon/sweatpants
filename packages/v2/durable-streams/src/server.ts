import { createReadableStream, type Runtime, type Stream } from "@sweatpan.ts/runtime";
import type { DurableStreamResponseOptions } from "./contracts.ts";
import {
  formatDurableStreamControlEvent,
  formatDurableStreamDataEvent,
  formatStreamOffset,
  STREAM_NEXT_OFFSET_HEADER,
} from "./framing.ts";

/** Serve a lazy, caller-owned item stream as a Durable Streams SSE Response.
 * Starting the stream happens only when the response body is read. Each item is
 * emitted as a JSON array in an `event: data` frame followed by a closing
 * `event: control` frame with the final offset and `streamClosed: true`. */
export function createDurableStreamResponse<T, Y>(
  runtime: Runtime<Y>,
  items: Stream<T, void, Y>,
  options: DurableStreamResponseOptions = {},
): Response {
  const initialOffset = options.initialOffset ?? 0;
  const encoder = new TextEncoder();
  const bytes: Stream<Uint8Array, void, Y> = {
    *[Symbol.iterator]() {
      const subscription = yield* items;
      let offset = initialOffset;
      let closed = false;
      return {
        *next() {
          if (closed) {
            return { done: true as const, value: undefined };
          }
          const item = yield* subscription.next();
          if (item.done) {
            closed = true;
            const control = formatDurableStreamControlEvent({
              streamNextOffset: formatStreamOffset(offset),
              streamClosed: true,
              upToDate: true,
            });
            return { done: false as const, value: encoder.encode(control) };
          }
          offset++;
          const frame = formatDurableStreamDataEvent([item.value]);
          return { done: false as const, value: encoder.encode(frame) };
        },
      };
    },
  };
  const headers = new Headers(options.headers);
  headers.set("Content-Type", "text/event-stream");
  headers.set("Cache-Control", "no-store");
  headers.set(STREAM_NEXT_OFFSET_HEADER, formatStreamOffset(initialOffset));
  return new Response(createReadableStream(runtime, bytes), { headers });
}
