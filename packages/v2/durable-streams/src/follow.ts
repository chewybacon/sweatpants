import { STREAM_CLOSED_HEADER, STREAM_NEXT_OFFSET_HEADER } from "./framing.ts";
import type { ReadStreamWindow, StreamWindow } from "./contracts.ts";
import { InterruptedRead } from "./retry-read.ts";

/** Bind a fetch transport once. Read one entire JSON window or fail without delivering it. */
export function createHttpWindowReader(fetchWindow: typeof fetch): ReadStreamWindow {
  return async (resource, after, signal) => {
    const url = new URL(resource);
    url.searchParams.set("live", "long-poll");
    url.searchParams.set("offset", after);
    let response: Response;
    try {
      response = await fetchWindow(url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
      });
    } catch (error) {
      signal.throwIfAborted();
      throw new InterruptedRead(0, error);
    }
    if (!response.ok) {
      await response.body?.cancel();
      const failure = new Error(`Stream read rejected: ${response.status}`);
      if (![408, 429, 502, 503, 504].includes(response.status)) {
        throw failure;
      }
      const hint = response.headers.get("retry-after") ?? "";
      const ms = /^\d+$/.test(hint)
        ? Number(hint) * 1000
        : Math.max(0, (Date.parse(hint) || 0) - Date.now());
      throw new InterruptedRead(ms, failure);
    }
    let body: string;
    try {
      body = await response.text();
    } catch (error) {
      signal.throwIfAborted();
      throw new InterruptedRead(0, error);
    }
    const items: unknown = response.status === 204 ? [] : JSON.parse(body);
    const nextOffset = response.headers.get(STREAM_NEXT_OFFSET_HEADER);
    if (!Array.isArray(items) || !nextOffset || (items.length && nextOffset === after)) {
      throw new Error("Invalid stream window");
    }
    return { items, nextOffset, closed: response.headers.get(STREAM_CLOSED_HEADER) === "true" };
  };
}

/** Follow whole windows using the supplied read policy. Save the offset after applying a window. */
export async function* followRetainedStream(
  read: ReadStreamWindow,
  resource: URL,
  after: string,
  signal: AbortSignal,
): AsyncGenerator<StreamWindow> {
  while (true) {
    signal.throwIfAborted();
    const window = await read(resource, after, signal);
    yield window;
    if (window.closed) {
      return;
    }
    after = window.nextOffset;
  }
}
