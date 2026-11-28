import { chatCommand, type ChatCommand } from "@sweatpan.ts/chat";
import { createDurableStreamResponse } from "@sweatpan.ts/durable-streams";
import { createSession, type Runtime, type Stream } from "@sweatpan.ts/runtime";
import type { ChatHttpHandlers, ChatHttpHandlersOptions } from "./contracts.ts";

/** Serve a request-owned chat attempt over a Durable Streams SSE response.
 * Validates thread identity, same-origin mutations, and ChatCommand payloads.
 * Work starts only when the response body is read. */
export function createChatHttpHandlers<Y, Event = unknown>(
  runtime: Runtime<Y>,
  options: ChatHttpHandlersOptions<Y, Event>,
  project: (source: Stream<Event, void, Y>) => Stream<unknown, void, Y> = (source) => source,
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
    // The request owns production; the web reader only pulls delivery.
    // Start inside the delivery scope so an unread/cancelled response starts no work.
    const items: Stream<unknown, void, Y> = {
      *[Symbol.iterator]() {
        const session = yield* createSession(runtime, (input: ChatCommand | null) => {
          const run = options.createRun(thread, input);
          return { run: () => run.run(request.signal), events: (offset) => run.events(offset) };
        });
        const attempt = yield* session.send(command);
        return yield* project(attempt.events());
      },
    };
    return createDurableStreamResponse(runtime, items);
  }
  return {
    GET: handle,
    POST: handle,
    ANY: () => new Response(null, { status: 405, headers: { Allow: "GET, POST" } }),
  };
}
