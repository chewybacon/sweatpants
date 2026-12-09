import { once } from "node:events";
import { createServer } from "node:http";
import { expect, onTestFinished, vi } from "vitest";

export type ResponsesScriptPart =
  | {
      readonly type: "text";
      readonly chunks: readonly (
        | string
        | { readonly delta: string; readonly wait?: Promise<void> }
      )[];
    }
  | {
      readonly type: "tool";
      readonly name: string;
      readonly callId?: string;
      readonly arguments?: string;
    };

export type ResponsesScriptEntry =
  | { readonly text: readonly string[]; readonly omitResponseId?: boolean }
  | { readonly tool: string; readonly callId?: string; readonly omitResponseId?: boolean }
  | { readonly parts: readonly ResponsesScriptPart[]; readonly omitResponseId?: boolean };

function normalizeParts(entry: ResponsesScriptEntry): readonly ResponsesScriptPart[] {
  if ("parts" in entry) {
    return entry.parts;
  }
  if ("tool" in entry) {
    return [{ type: "tool", name: entry.tool, callId: entry.callId }];
  }
  return [{ type: "text", chunks: entry.text }];
}

// The installed Pi OpenAI catalog selects the Responses API, not Chat Completions.
export async function responsesServer(...script: ResponsesScriptEntry[]) {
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
    const responseId = reply.omitResponseId ? undefined : `resp_${requests.length}`;
    const send = (event: unknown) => {
      if (!res.destroyed) {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
    };
    send({ type: "response.created", response: { id: responseId } });
    const parts = normalizeParts(reply);
    for (const [outputIndex, part] of parts.entries()) {
      if (part.type === "tool") {
        const item = {
          id: `fc_${outputIndex + 1}`,
          type: "function_call",
          call_id: part.callId ?? "call_ttt",
          name: part.name,
          arguments: part.arguments ?? "{}",
        };
        send({ type: "response.output_item.added", output_index: outputIndex, item });
        send({ type: "response.output_item.done", output_index: outputIndex, item });
      } else {
        const item = { id: `msg_${outputIndex + 1}`, type: "message", role: "assistant" };
        send({
          type: "response.output_item.added",
          output_index: outputIndex,
          item: { ...item, content: [] },
        });
        let full = "";
        for (const chunk of part.chunks) {
          const delta = typeof chunk === "string" ? chunk : chunk.delta;
          if (typeof chunk !== "string" && chunk.wait) {
            await chunk.wait;
          }
          if (res.destroyed) {
            return;
          }
          full += delta;
          send({ type: "response.output_text.delta", output_index: outputIndex, delta });
        }
        send({
          type: "response.output_item.done",
          output_index: outputIndex,
          item: { ...item, content: [{ type: "output_text", text: full }] },
        });
      }
    }
    send({ type: "response.completed", response: { id: responseId, status: "completed" } });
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
