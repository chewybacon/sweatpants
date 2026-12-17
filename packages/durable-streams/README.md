# @sweatpants/durable-streams

For retention and session setup, see [yo-workflow](../../apps/yo-workflow/src/server/application.ts).
[`setupDurableStreams`](../durable-chat-runtime/src/response-streams/setup.ts)
requires a host or turn owner, supplied explicitly or through the current scope.

`TokenBuffer.read(afterLSN, limit?)` returns at most `limit` tokens when supplied;
`lsn` remains the stream's tail, not the end of that batch. Advance a reader by
the number of tokens actually consumed. `createPullStream` reads batches of 256
only when demanded and releases consumed payload references. It remains an
Effection pull stream; batching does not create a background reader.

The Redis adapter stores token LSNs as Redis stream IDs so bounded reads seek
directly to the reconnect offset. Its `lsn-v1` response-buffer format rejects
older buffers with an explicit key-reset diagnostic. This concerns transient
response delivery, not the execution journal.
