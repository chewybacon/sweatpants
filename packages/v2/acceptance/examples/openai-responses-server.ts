import { once } from "node:events";
import { createServer } from "node:http";
import { expect, onTestFinished, vi } from "vitest";

// The installed Pi OpenAI catalog selects the Responses API, not Chat Completions.
export async function responsesServer(...script: ({ text: string[] } | { tool: string })[]) {
  const requests: {
    tools: unknown;
    input: { type?: string; role?: string; output?: unknown }[];
  }[] = [];
  const server = createServer(async (req, res) => {
    if (req.url !== "/v1/responses") {
      res.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const chunk of req) {
      body += chunk;
    }
    requests.push(JSON.parse(body));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const reply = script.shift();
    if (!reply) {
      res.end("unexpected request");
      return;
    }
    const chunks = "text" in reply ? reply.text : [];
    const item =
      "tool" in reply
        ? {
            id: "fc_1",
            type: "function_call",
            call_id: "call_ttt",
            name: reply.tool,
            arguments: "{}",
          }
        : { id: "msg_1", type: "message", role: "assistant" };
    const events = [
      { type: "response.created", response: { id: "resp_1" } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
      ...chunks.map((delta) => ({ type: "response.output_text.delta", output_index: 0, delta })),
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { ...item, content: [{ type: "output_text", text: chunks.join("") }] },
      },
      { type: "response.completed", response: { id: "resp_1", status: "completed" } },
    ];
    for (const event of events) {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    }
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    vi.unstubAllEnvs();
    expect(script).toHaveLength(0);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Missing loopback address");
  }
  vi.stubEnv("OPENAI_API_KEY", "fixture");
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, requests };
}
