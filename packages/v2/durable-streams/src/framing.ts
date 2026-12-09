const OFFSET_WIDTH = 16;

/** Canonical Durable Streams response header for the next read offset. */
export const STREAM_NEXT_OFFSET_HEADER = "Stream-Next-Offset";
/** Canonical Durable Streams response header indicating a closed stream. */
export const STREAM_CLOSED_HEADER = "Stream-Closed";
/** Canonical Durable Streams response header indicating catch-up completion. */
export const STREAM_UP_TO_DATE_HEADER = "Stream-Up-To-Date";

/** Format a non-negative integer item offset as a fixed-width sortable offset string. */
export function formatStreamOffset(offset: number): string {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new RangeError(`Invalid stream offset: ${offset}`);
  }
  return String(offset).padStart(OFFSET_WIDTH, "0");
}

/** Encode a batch of JSON-serializable items as a Durable Streams SSE data event.
 * Throws TypeError if any item has no JSON representation (e.g. undefined, function, symbol, bigint). */
export function formatDurableStreamDataEvent(items: readonly unknown[]): string {
  const serialized: string[] = [];
  for (const item of items) {
    const json = JSON.stringify(item);
    if (json === undefined) {
      throw new TypeError("Durable stream item has no JSON representation");
    }
    serialized.push(json);
  }
  return `event: data\ndata: [${serialized.join(",")}]\n\n`;
}

/** Encode a Durable Streams SSE control event carrying the current offset and close flag. */
export function formatDurableStreamControlEvent(control: {
  readonly streamNextOffset: string;
  readonly streamClosed?: boolean;
  readonly upToDate?: boolean;
}): string {
  return `event: control\ndata: ${JSON.stringify(control)}\n\n`;
}
