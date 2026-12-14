import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { createTrips } from "./server.ts";

export const port = Number(process.env.PORT ?? 4178);
export const origin = `http://127.0.0.1:${port}`;
export function createTripsHandler(trips: ReturnType<typeof createTrips>) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    if (
      req.headers.origin !== origin ||
      req.headers.host !== new URL(origin).host ||
      req.method !== "POST"
    ) {
      res.writeHead(403).end();
      return;
    }
    try {
      const request = new Request(origin + "/trips" + req.url, {
        method: "POST",
        headers: req.headers as HeadersInit,
        body: Readable.toWeb(req) as ReadableStream,
        duplex: "half",
      } as RequestInit);
      const result = await trips.fetch(request);
      res.writeHead(result.status, {
        ...Object.fromEntries(result.headers),
        "cache-control": "no-store",
      });
      res.end(await result.text());
    } catch {
      res.writeHead(500).end();
    }
  };
}
