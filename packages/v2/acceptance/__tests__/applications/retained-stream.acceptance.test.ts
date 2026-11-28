import { expect, it } from "vitest";
import {
  createMemoryRetainedStream,
  createStreamReaders,
  restrictStreamReaders,
  serveRetainedStream,
} from "@sweatpan.ts/durable-streams";
import {
  createHttpWindowReader,
  retryInterruptedReads,
  followRetainedStream,
  readDurableStreamResponse,
  StreamTruncatedError,
} from "@sweatpan.ts/durable-streams/client";

import { forEachRuntime } from "../runtime/assembly.ts";

forEachRuntime((runtime) => {
  function setup() {
    const { reader, writer } = createMemoryRetainedStream();
    const readers = createStreamReaders(runtime.composition, "retained-stream.test", {
      *acquire(id) {
        return id === "/run" ? reader : null;
      },
    });
    const serve = (request: Request) =>
      runtime.start(() =>
        serveRetainedStream(runtime, readers, new URL(request.url).pathname, request),
      ).result;
    return { reader, writer, readers, serve };
  }
  it(`${runtime.name}: acquisition policy applies only in its scope and never conveys write authority`, async () => {
    const { writer, readers, serve } = setup();
    writer.append(["private"]);
    const request = new Request("http://localhost/run");
    const denied = runtime.start(function* () {
      yield* readers.around(restrictStreamReaders(new Set()));
      return yield* serveRetainedStream(runtime, readers, "/run", request);
    }).result;
    const visible = await serve(request);
    expect(await visible.json()).toEqual(["private"]);
    expect((await denied).status).toBe(404);
    const acquired = await runtime.start(() => readers.operations.acquire("/run")).result;
    expect(acquired).not.toBeNull();
    expect(acquired).not.toHaveProperty("append");
    expect(acquired).not.toHaveProperty("close");
  });

  it(`${runtime.name}: a second reader can resume the same retained stream without restarting production`, async () => {
    const { writer, serve } = setup();
    const resource = new URL("http://localhost/run");
    const fetchStream: typeof fetch = (input, init) => serve(new Request(input, init));
    const signal = new AbortController().signal;
    const first = { text: "first" };
    const [after] = writer.append([first]);
    first.text = "mutated";
    const snapshot = await fetchStream(resource);
    expect(await snapshot.json()).toEqual([{ text: "first" }]);
    expect(
      (await fetchStream(resource, { headers: { "If-None-Match": snapshot.headers.get("etag")! } }))
        .status,
    ).toBe(304);
    expect(
      (await fetchStream(resource, { method: "HEAD" })).headers.get("stream-next-offset"),
    ).toBe(after);
    const reader = followRetainedStream(
      createHttpWindowReader(fetchStream),
      resource,
      after!,
      signal,
    );
    const live = reader.next();
    expect(() => writer.append(["not committed", undefined])).toThrow();
    const offsets = writer.append(["second", "third"]);
    expect((await live).value).toEqual({
      items: ["second", "third"],
      nextOffset: offsets[1],
      closed: false,
    });
    const last = reader.next();
    writer.close();
    expect((await last).value).toMatchObject({ items: [], closed: true });
    expect((await reader.next()).done).toBe(true);
    const items: unknown[] = [];
    const resumed = await fetchStream(`${resource}?offset=${after}&live=sse`);
    expect(
      await readDurableStreamResponse(resumed, (item) => {
        items.push(item);
      }),
    ).toEqual({ closed: true, nextOffset: offsets[1] });
    expect(items).toEqual(["second", "third"]);
    expect((await fetchStream(`${resource}?offset=garbage`)).status).toBe(400);
    expect(() => writer.append(["late"])).toThrow();
  });

  it(`${runtime.name}: retry after a broken response body delivers its window once`, async () => {
    const { writer, serve } = setup();
    const [after] = writer.append(["seen", "unseen"]);
    writer.close();
    const offsets: (string | null)[] = [];
    const read = createHttpWindowReader(async (input, init) => {
      const request = new Request(input, init);
      offsets.push(new URL(request.url).searchParams.get("offset"));
      const response = await serve(request);
      if (offsets.length !== 1) {
        return response;
      }
      await response.body?.cancel();
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("connection reset"));
          },
        }),
        { headers: response.headers },
      );
    });
    const reader = followRetainedStream(
      retryInterruptedReads(read),
      new URL("http://localhost/run"),
      after!,
      new AbortController().signal,
    );
    const delivered = [];
    for await (const window of reader) {
      delivered.push(...window.items);
    }
    expect(delivered).toEqual(["unseen"]);
    expect(offsets).toEqual([after, after]);
  });

  it(`${runtime.name}: cancelling a waiting read leaves the producer and other readers alone`, async () => {
    const { reader, writer, serve } = setup();
    const stop = new AbortController();
    const waiting = serve(
      new Request("http://localhost/run?offset=now&live=sse", { signal: stop.signal }),
    );
    stop.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    writer.append(["still active"]);
    expect(reader.snapshot("-1").items).toEqual(["still active"]);
  });
});

it("an interrupted SSE frame is not a clean end of stream", async () => {
  await expect(
    readDurableStreamResponse(new Response('event: data\ndata: ["half'), () => {}),
  ).rejects.toBeInstanceOf(StreamTruncatedError);
});
