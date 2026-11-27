import type { ChatCommand, ChatView } from "@sweatpan.ts/protocols";
import type { StreamingRun } from "@sweatpan.ts/runtime";

/** Supply one fresh run per valid request. */
export interface ChatHttpHandlersOptions<Y> {
  createRun(thread: string, command: ChatCommand | null): StreamingRun<ChatView, unknown, Y>;
}

type RouteContext = { readonly request: Request; readonly params: { readonly thread: string } };

/** Web-standard handlers for a threaded chat endpoint. */
export interface ChatHttpHandlers {
  GET(context: RouteContext): Promise<Response>;
  POST(context: RouteContext): Promise<Response>;
  ANY(): Response;
}
