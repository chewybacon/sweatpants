import type { Operation } from "@standard-durability/core";
import type { Runtime } from "@sweatpan.ts/runtime";
import type { RetainedStreamReader, StreamReadersApi } from "./contracts.ts";
import { InvalidStreamOffset } from "./retained.ts";
import {
  formatDurableStreamControlEvent,
  formatDurableStreamDataEvent,
  STREAM_CLOSED_HEADER,
  STREAM_NEXT_OFFSET_HEADER,
  STREAM_UP_TO_DATE_HEADER,
} from "./framing.ts";

/** Serve one retained JSON resource. Routing and access checks belong to the caller.
 * Live reads serve one window. Reopen from its next offset to continue tailing. */
export function* serveRetainedStream<Y>(
  runtime: Runtime<Y>,
  readers: StreamReadersApi<Y>,
  resource: string,
  request: Request,
): Operation<Response, Y> {
  return yield* runtime.withSignal(request.signal, function* () {
    const stream = yield* readers.operations.acquire(resource);
    if (!stream) {
      return new Response(null, { status: 404 });
    }
    return yield* runtime.fromPromise((signal) => serveWindow(stream, request, signal));
  });
}

async function serveWindow(
  stream: RetainedStreamReader,
  request: Request,
  signal: AbortSignal,
): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const live = params.get("live");
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  if (live !== null && live !== "sse" && live !== "long-poll") {
    return new Response(null, { status: 400 });
  }
  const head = request.method === "HEAD";
  const offset = params.get("offset") ?? "-1";
  const start = offset === "now" ? stream.head().nextOffset : offset;
  const timeout = AbortSignal.timeout(20_000);
  try {
    const window = head
      ? { ...stream.head(), items: [] }
      : live
        ? await stream.read(start, AbortSignal.any([signal, timeout])).catch((error: unknown) => {
            if (!signal.aborted && timeout.aborted && error === timeout.reason) {
              return stream.snapshot(start);
            }
            throw error;
          })
        : stream.snapshot(start);
    const headers = new Headers({
      "Cache-Control": "no-store",
      "Content-Type": live === "sse" ? "text/event-stream" : "application/json",
      [STREAM_NEXT_OFFSET_HEADER]: window.nextOffset,
      [STREAM_UP_TO_DATE_HEADER]: "true",
    });
    if (window.closed) {
      headers.set(STREAM_CLOSED_HEADER, "true");
    }
    if (!live) {
      const tag = `"${head ? "head" : start}:${window.nextOffset}:${window.closed ? "closed" : "open"}"`;
      headers.set("ETag", tag);
      if (request.headers.get("If-None-Match") === tag) {
        return new Response(null, { status: 304, headers });
      }
    }
    if (head) {
      return new Response(null, { headers });
    }
    if (live === "sse") {
      const data = window.items.length ? formatDurableStreamDataEvent(window.items) : "";
      return new Response(
        data +
          formatDurableStreamControlEvent({
            streamNextOffset: window.nextOffset,
            upToDate: true,
            streamClosed: window.closed,
          }),
        { headers },
      );
    }
    if (live && !window.items.length) {
      return new Response(null, { headers, status: 204 });
    }
    return Response.json(window.items, { headers });
  } catch (error) {
    if (error instanceof InvalidStreamOffset) {
      return new Response(null, { status: 400 });
    }
    throw error;
  }
}
