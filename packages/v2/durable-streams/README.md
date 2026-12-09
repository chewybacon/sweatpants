# @sweatpan.ts/durable-streams

Payload-agnostic HTTP stream transport implementing Durable Streams SSE wire framing (`event: data` JSON arrays and `event: control` metadata frames):

- **Server (`@sweatpan.ts/durable-streams`):** `createDurableStreamResponse(runtime, stream, options?)` lazily serves a caller-owned item stream as Durable Streams SSE with `Stream-Next-Offset` and `Cache-Control: no-store`, emitting a closing `event: control` frame with the final offset and `streamClosed: true` once the attempt stream finishes.
- **Browser (`@sweatpan.ts/durable-streams/client`):** `readDurableStreamResponse(response, onItem, signal?)` parses Durable Streams SSE (`event: data`, `event: control`, and default `message` fallback; unknown named events are ignored) and `application/json` snapshot arrays, with clean `AbortSignal` cancellation. Zero runtime or server dependencies.

### Retained resources

`createMemoryRetainedStream()` returns separate reader and writer handles. The producer keeps the writer. Bind named readers with `createStreamReaders(runtime.composition, name, driver)`. Run `serveRetainedStream(runtime, readers, name, request)` in the request scope. It acquires only a reader. To conceal other resources, install `readers.around(restrictStreamReaders(allowed))` in that scope before serving. This policy does not revoke existing handles or authenticate callers. Dropping all handles drops retention. There is no disk store, pruning, multi-writer fencing or crash recovery here.

GET returns a bounded JSON window and its next offset. `live=long-poll` and `live=sse` wait for a window at the tail. Reopen from the returned offset to continue. At browser assembly, bind `read = createHttpWindowReader(fetch)`. Use `retryInterruptedReads(read)` instead for bounded retries. Pass the selected read to `followRetainedStream(read, url, after, signal)`. Apply the whole window before saving its offset. Treat offsets as opaque and use them only on the originating resource. This implements the retained read path, not the full Durable Streams protocol. Resource creation, remote append and deletion are outside this handler.

**Existing chat routes:** Chat commands are server-owned, but each HTTP response still serves one closed attempt stream. Offsets identify positions within that attempt stream; server-side cross-request stream retention and `?offset=` resume are not yet implemented here and require a retained stream registry.
