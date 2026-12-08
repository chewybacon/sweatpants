import { type ChatCommand, type ChatView } from "@sweatpan.ts/chat";
import { chatCommand } from "@sweatpan.ts/chat/wire";
import { createDurableStreamResponse } from "@sweatpan.ts/durable-streams";
import {
  createSession,
  type Attempt,
  type Runtime,
  type RuntimeExecution,
  type Session,
  type Stream,
} from "@sweatpan.ts/runtime";
import type { ChatHttpHandlersOptions, ChatHttpServer } from "./contracts.ts";

type CommandSession<Event, Y> = Session<
  { readonly thread: string; readonly command: ChatCommand },
  Event,
  ChatView,
  Y
>;

/** Serve a threaded chat over Durable Streams SSE with server-owned commands.
 * Validates thread identity, same-origin mutations and ChatCommand payloads.
 * A POST starts its command in this server's scope before responding; aborting or
 * dropping the response ends only that reader. A GET read belongs to its response:
 * it starts when the body is read and never samples or acquires a Guest.
 * `close` is physical shutdown: it stops admission, then stops and joins admitted
 * commands without recording durable cancellation. Callers own authorization. */
export function createChatHttpServer<Y, Event = unknown>(
  runtime: Runtime<Y>,
  options: ChatHttpHandlersOptions<Y, Event>,
  project: (source: Stream<Event, void, Y>) => Stream<unknown, void, Y> = (source) => source,
): ChatHttpServer {
  let closed = false;
  let owner:
    | { execution: RuntimeExecution<void>; session: Promise<CommandSession<Event, Y>> }
    | undefined;
  let stop: () => void = () => {};
  const stopped = new Promise<void>((resolve) => {
    stop = resolve;
  });

  // The owner scope starts with the first command, so construction acquires nothing.
  function acquire() {
    if (closed) {
      return Promise.reject(new ChatServerClosed());
    }
    if (!owner) {
      let ready!: (session: CommandSession<Event, Y>) => void;
      let failed!: (error: unknown) => void;
      const session = new Promise<CommandSession<Event, Y>>((resolve, reject) => {
        ready = resolve;
        failed = reject;
      });
      const execution = runtime.start(function* () {
        ready(
          yield* createSession(runtime, (input: { thread: string; command: ChatCommand }) =>
            options.createRun(input.thread, input.command),
          ),
        );
        yield* runtime.fromPromise(() => stopped);
      });
      // Settling after acquisition is a no-op; a failed acquisition fails its callers.
      execution.result.then(() => failed(new ChatServerClosed()), failed);
      owner = { execution, session };
    }
    return owner.session;
  }

  async function start(thread: string, command: ChatCommand): Promise<Attempt<Event, ChatView, Y>> {
    const session = await acquire();
    try {
      return await runtime.start(() => session.send({ thread, command })).result;
    } catch (error) {
      // The session rejects sends once close has begun to exit its scope.
      throw closed ? new ChatServerClosed() : error;
    }
  }

  async function handle({ request, params }: { request: Request; params: { thread: string } }) {
    if (closed) {
      return unavailable();
    }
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
    if (command === null) {
      return createDurableStreamResponse(runtime, project(read(runtime, options, thread, request)));
    }
    // A reader that left before admission submits nothing.
    request.signal.throwIfAborted();
    let attempt: Attempt<Event, ChatView, Y>;
    try {
      attempt = await start(thread, command);
    } catch (error) {
      if (error instanceof ChatServerClosed) {
        return unavailable();
      }
      throw error;
    }
    const response = createDurableStreamResponse(runtime, project(attempt.events()));
    // Aborting delivery cancels only this reader, never the server-owned command.
    const body = response.body!.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), {
      signal: request.signal,
    });
    return new Response(body, { status: response.status, headers: response.headers });
  }

  return {
    handlers: {
      GET: handle,
      POST: handle,
      ANY: () => new Response(null, { status: 405, headers: { Allow: "GET, POST" } }),
    },
    async close() {
      closed = true;
      stop();
      await owner?.execution.result;
    },
  };
}

/** A read-only attempt owned by its response: an unread or cancelled body starts no work. */
function read<Y, Event>(
  runtime: Runtime<Y>,
  options: ChatHttpHandlersOptions<Y, Event>,
  thread: string,
  request: Request,
): Stream<Event, void, Y> {
  return {
    *[Symbol.iterator]() {
      const session = yield* createSession(runtime, (input: null) => {
        const run = options.createRun(thread, input);
        return { run: () => run.run(request.signal), events: (offset) => run.events(offset) };
      });
      const attempt = yield* session.send(null);
      return yield* attempt.events();
    },
  };
}

class ChatServerClosed extends Error {
  constructor() {
    super("Chat server closed");
  }
}

function unavailable() {
  return new Response(null, { status: 503 });
}
