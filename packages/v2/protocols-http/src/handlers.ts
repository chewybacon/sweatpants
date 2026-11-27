import {
  createReadableStream,
  createSession,
  type Runtime,
  type Stream,
} from "@sweatpan.ts/runtime";
import { chatCommand, type ChatCommand } from "@sweatpan.ts/protocols";
import type { ChatHttpHandlers, ChatHttpHandlersOptions } from "./contracts.ts";

/** Serve a request-owned chat attempt as a lazy SSE response. */
export function createChatHttpHandlers<Y>(
  runtime: Runtime<Y>,
  options: ChatHttpHandlersOptions<Y>,
): ChatHttpHandlers {
  async function handle({ request, params }: { request: Request; params: { thread: string } }) {
    const thread = params.thread;
    if (!/^[a-zA-Z0-9_-]{1,200}$/.test(thread)) {
      return Response.json({ error: "Invalid thread" }, { status: 400 });
    }
    if (
      request.method !== "GET" &&
      request.headers.has("origin") &&
      request.headers.get("origin") !== new URL(request.url).origin
    ) {
      return new Response(null, { status: 403 });
    }
    const parsed =
      request.method === "GET"
        ? undefined
        : chatCommand.safeParse(await request.json().catch(() => null));
    if (parsed && !parsed.success) {
      return Response.json({ error: "Invalid command" }, { status: 400 });
    }
    const command = parsed?.data ?? null;
    const encoder = new TextEncoder();
    // The request owns production; the web reader only pulls delivery.
    // Start inside the delivery scope so an unread/cancelled response starts no work.
    const source: Stream<Uint8Array, void, Y> = {
      *[Symbol.iterator]() {
        const session = yield* createSession(runtime, (input: ChatCommand | null) => {
          const run = options.createRun(thread, input);
          return { run: () => run.run(request.signal), events: (offset) => run.events(offset) };
        });
        const attempt = yield* session.send(command);
        const events = yield* attempt.events();
        return {
          *next() {
            const item = yield* events.next();
            if (item.done) {
              return item;
            }
            const data = JSON.stringify(item.value);
            if (data === undefined) {
              throw new TypeError("Chat run event has no JSON representation");
            }
            return {
              done: false as const,
              value: encoder.encode(`data: ${data}\n\n`),
            };
          },
        };
      },
    };
    return new Response(createReadableStream(runtime, source), {
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" },
    });
  }
  return {
    GET: handle,
    POST: handle,
    ANY: () => new Response(null, { status: 405, headers: { Allow: "GET, POST" } }),
  };
}
