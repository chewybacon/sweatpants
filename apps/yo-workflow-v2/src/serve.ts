import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { createTrips } from "./server.ts";
import { createTripsHandler, origin, port } from "./http.ts";

const trips = createTripsHandler(createTrips("data/trips.sqlite"));
const types: Record<string, string> = {
  ".js": "text/javascript",
  ".css": "text/css",
  ".html": "text/html",
};
const server = createServer(async (req, res) => {
  const path = req.url?.split("?")[0] ?? "";
  if (path.startsWith("/trips/")) {
    return trips(req, res);
  }
  const file = path === "/" ? "/index.html" : path;
  const type = types[extname(file)];
  if (
    req.method === "GET" &&
    type &&
    (file === "/index.html" || /^\/assets\/[\w.-]+$/.test(file))
  ) {
    try {
      const body = await readFile(new URL("../dist" + file, import.meta.url));
      res.writeHead(200, { "content-type": type }).end(body);
      return;
    } catch {
      // Never serve files outside the browser build.
    }
  }
  res.writeHead(404).end();
});
server.listen(port, "127.0.0.1", () => console.log(origin));
