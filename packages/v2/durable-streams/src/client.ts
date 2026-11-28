import type { DurableStreamControl, DurableStreamReadResult } from "./contracts.ts";
import { STREAM_CLOSED_HEADER, STREAM_NEXT_OFFSET_HEADER } from "./framing.ts";

export type { DurableStreamControl, DurableStreamReadResult } from "./contracts.ts";
export {
  formatDurableStreamControlEvent,
  formatDurableStreamDataEvent,
  formatStreamOffset,
  STREAM_CLOSED_HEADER,
  STREAM_NEXT_OFFSET_HEADER,
  STREAM_UP_TO_DATE_HEADER,
} from "./framing.ts";

export type { ReadStreamWindow, StreamHead, StreamWindow } from "./contracts.ts";
export { retryInterruptedReads } from "./retry-read.ts";
export { createHttpWindowReader, followRetainedStream } from "./follow.ts";

/** Raised when an SSE response closes with an incomplete trailing frame. */
export class StreamTruncatedError extends Error {}

function parseSseBlock(block: string): { event: string; data: string } | undefined {
  let event = "message";
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^ /, ""));
    }
  }
  if (!dataLines.length) {
    return undefined;
  }
  return { event, data: dataLines.join("\n") };
}

async function readTextWithSignal(response: Response, signal?: AbortSignal): Promise<string> {
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal?.aborted) {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    return "";
  }
  signal?.addEventListener("abort", abort, { once: true });
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (signal?.aborted) {
        return text;
      }
      if (chunk.done) {
        text += decoder.decode();
        return text;
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}

/** Read a Durable Streams HTTP response (SSE or JSON snapshot) and invoke onItem
 * for every delivered item in order. Respects AbortSignal cancellation cleanly,
 * including pre-aborted signals and stalled bodies. Unknown named SSE events are ignored. */
export async function readDurableStreamResponse(
  response: Response,
  onItem: (item: unknown) => Promise<void> | void,
  signal?: AbortSignal,
): Promise<DurableStreamReadResult> {
  let nextOffset = response.headers.get(STREAM_NEXT_OFFSET_HEADER) ?? undefined;
  let closed = response.headers.get(STREAM_CLOSED_HEADER)?.toLowerCase() === "true";

  if (signal?.aborted) {
    await response.body?.cancel().catch(() => {});
    return { nextOffset, closed };
  }

  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("application/json")) {
    const raw = await readTextWithSignal(response, signal);
    if (signal?.aborted) {
      return { nextOffset, closed };
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error("Durable stream JSON response must be an array");
    }
    for (const item of parsed) {
      if (signal?.aborted) {
        return { nextOffset, closed };
      }
      await onItem(item);
    }
    return { nextOffset, closed };
  }

  if (!response.body) {
    throw new Error("Durable stream response has no body");
  }

  const reader = response.body.getReader();
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      if (signal?.aborted) {
        return { nextOffset, closed };
      }
      const chunk = await reader.read();
      if (signal?.aborted) {
        return { nextOffset, closed };
      }
      buffer += decoder.decode(chunk.value, { stream: !chunk.done });
      let boundary: RegExpExecArray | null;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        const block = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const parsed = parseSseBlock(block);
        if (!parsed) {
          continue;
        }
        if (parsed.event === "control") {
          const control = JSON.parse(parsed.data) as Partial<DurableStreamControl>;
          if (typeof control.streamNextOffset === "string") {
            nextOffset = control.streamNextOffset;
          }
          if (control.streamClosed === true) {
            closed = true;
          }
          continue;
        }
        if (parsed.event === "data") {
          const batch: unknown = JSON.parse(parsed.data);
          if (!Array.isArray(batch)) {
            throw new Error("Durable stream data event must contain a JSON array");
          }
          for (const item of batch) {
            if (signal?.aborted) {
              return { nextOffset, closed };
            }
            await onItem(item);
          }
          continue;
        }
        if (parsed.event === "message") {
          const single: unknown = JSON.parse(parsed.data);
          if (signal?.aborted) {
            return { nextOffset, closed };
          }
          await onItem(single);
        }
      }
      if (chunk.done) {
        if (buffer.trim()) {
          throw new StreamTruncatedError("Stream ended inside an SSE frame");
        }
        break;
      }
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }

  return { nextOffset, closed };
}
