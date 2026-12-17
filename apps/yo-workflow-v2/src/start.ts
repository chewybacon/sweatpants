import { createServer } from "vite";
import { createTrips } from "./development.ts";
import { createTripsHandler, port } from "./http.ts";

const handler = createTripsHandler(createTrips("data/trips.sqlite"));
const server = await createServer({
  server: { port, host: "127.0.0.1", strictPort: true },
  plugins: [
    {
      name: "trips",
      configureServer(dev) {
        dev.middlewares.use("/trips", handler);
      },
    },
  ],
});
await server.listen();
server.printUrls();
