import { expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTrips } from "../../../../../apps/yo-workflow-v2/src/development.ts";
import { input, source } from "../../../../../apps/yo-workflow-v2/src/program.ts";

function client(app: ReturnType<typeof createTrips>) {
  return async (operation: string, data: unknown) => {
    const response = await app.fetch(
      new Request("http://localhost/trips/" + operation, {
        method: "POST",
        body: JSON.stringify(data),
      }),
    );
    return response.json();
  };
}

it("reopens the second seat with the original grant, ticket and reply receipts", async () => {
  const directory = mkdtempSync(join(tmpdir(), "trips-"));
  try {
    const database = join(directory, "trips.sqlite");
    const outbox = { tickets: [] as string[] };
    let send = client(createTrips(database, outbox));
    const submission = { commandId: "two", source, input };
    const admitted = await send("execute", submission);
    expect(admitted).toMatchObject({
      duplicate: false,
      snapshot: { state: "waiting", mode: "simulation" },
    });
    const { runId } = admitted.receipt;
    async function choose(value: unknown) {
      const [{ target, grant }] = await send("interactions", { runId });
      return { runId, target, grant, outcome: { ok: true, value } };
    }
    await send("respond", await choose({ flightId: "FL001" }));
    const first = await choose({ row: 2, seat: "B" });
    await send("respond", first);
    await send("respond", await choose({ flightId: "FL002" }));
    const second = await choose({ row: 3, seat: "B" });
    expect(outbox.tickets).toEqual(["SIM-1"]);
    send = client(createTrips(database, outbox));
    expect(await send("read", { runId })).toMatchObject({
      state: "waiting",
      waits: [{ key: "pickSeat" }],
    });
    expect(await send("respond", first)).toMatchObject({ duplicate: true });
    expect(await send("respond", { ...first, grant: second.grant })).toHaveProperty("kind");
    expect(await send("respond", await choose({ row: 1, seat: "A" }))).toHaveProperty(
      "kind",
      "invalid",
    );
    expect(await send("respond", second)).toMatchObject({
      accepted: true,
      snapshot: { state: "completed", value: { tickets: ["SIM-1", "SIM-2"], review: true } },
    });
    expect(await send("execute", submission)).toMatchObject({
      duplicate: true,
      receipt: { runId },
    });
    expect(outbox.tickets).toEqual(["SIM-1", "SIM-2"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 30000);
