import type { Api, Operation } from "@standard-durability/core";

/** Tail metadata captured at one instant. */
export interface StreamHead {
  readonly nextOffset: string;
  readonly closed: boolean;
}

/** A complete suffix through the captured tail. */
export interface StreamWindow extends StreamHead {
  readonly items: readonly unknown[];
}

/** Read authority for one resource. Reading never starts or stops production. */
export interface RetainedStreamReader {
  /** Inspect the tail without waiting. */
  head(): StreamHead;
  /** Return the suffix after the stream-owned offset without waiting. */
  snapshot(after: string): StreamWindow;
  /** Wait at the open tail for data, closure or reader cancellation. */
  read(after: string, signal: AbortSignal): Promise<StreamWindow>;
}

/** Producer authority for one retained stream. */
export interface RetainedStreamWriter {
  /** Append a whole JSON batch or nothing; return one offset per frame. */
  append(items: readonly unknown[]): readonly string[];
  /** Close permanently and wake waiting readers. */
  close(): void;
}

/** Producer-owned pair. Give observers only the reader. */
export interface RetainedStream {
  readonly reader: RetainedStreamReader;
  readonly writer: RetainedStreamWriter;
}

/** Scoped lookup. A missing or concealed resource has no reader. */
export interface StreamReaders<Y> {
  acquire(resource: string): Operation<RetainedStreamReader | null, Y>;
}

/** Scoped reader-lookup API facade. */
export type StreamReadersApi<Y> = Api<StreamReaders<Y>, Y>;

/** One browser read. Never advances the caller's offset on failure. */
export type ReadStreamWindow = (
  resource: URL,
  after: string,
  signal: AbortSignal,
) => Promise<StreamWindow>;

/** Control metadata emitted by a Durable Streams SSE control frame. */
export interface DurableStreamControl {
  readonly streamNextOffset: string;
  readonly streamClosed?: boolean;
  readonly upToDate?: boolean;
  readonly streamCursor?: string;
}

/** Options for serving a Durable Streams SSE response. */
export interface DurableStreamResponseOptions {
  /** Initial integer offset before the first delivered item (default 0). */
  readonly initialOffset?: number;
  /** Additional HTTP headers merged onto the response. */
  readonly headers?: HeadersInit;
}

/** Result returned after draining a Durable Streams HTTP response. */
export interface DurableStreamReadResult {
  readonly nextOffset: string | undefined;
  readonly closed: boolean;
}
