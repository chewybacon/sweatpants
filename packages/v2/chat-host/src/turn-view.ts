import type { Operation } from "@standard-durability/core";
import type { JournalReader } from "@sweatpan.ts/durable";
import type { CapabilityRequest } from "@sweatpan.ts/core";
import type { Runtime } from "@sweatpan.ts/runtime";
import type { ChatQuestionView, ChatTurnPartView, ChatTurnView } from "@sweatpan.ts/protocols";
import type { ReadChatTurnViewOptions } from "./contracts.ts";

type Reader<Y> = JournalReader<unknown, unknown, unknown, unknown, unknown, Y>;
type Entry = { id: string; request: unknown; outcome?: unknown };

function* entries<Y>(reader: Reader<Y>) {
  const state = yield* reader.read();
  const records: Entry[] = [];
  for (let offset = 0; offset < state.history.end.position; ) {
    const page = yield* state.history.read(
      offset,
      Math.min(128, state.history.end.position - offset),
    );
    if (!page.length) {
      throw new Error("Incomplete conversation history");
    }
    for (const entry of page) {
      records.push({ id: entry.receipt, request: entry.request, outcome: entry.outcome });
    }
    offset = page.at(-1)!.sequence + 1;
  }
  if (state.status === "running" && state.pending) {
    records.push({ id: state.pending.id, request: state.pending.request });
  }
  return { state, records };
}

/** Project persisted history and owned descendants without acquiring or running a Guest. */
export function* readChatTurnView<Y>(
  runtime: Runtime<Y>,
  options: ReadChatTurnViewOptions<Y>,
): Operation<ChatTurnView, Y> {
  const { program, reader, root, prompt } = options;
  const { state, records } = yield* entries(reader);
  if (state.program !== program.id) {
    throw new Error("Wrong chat program");
  }
  const parts: ChatTurnPartView[] = [];
  const calls = new Map<string, Extract<ChatTurnPartView, { type: "tool" }>>();
  function* questions(child: Reader<Y>): Operation<ChatQuestionView[], Y> {
    const detail = yield* entries(child);
    const contract = options.tools.find((tool) => tool.id === detail.state.program);
    const result: ChatQuestionView[] = [];
    for (const entry of detail.records) {
      const request = entry.request as CapabilityRequest;
      const declaration = Object.values(contract?.elicits ?? {}).find(
        (effect) => effect.id === request.effect,
      );
      if (declaration) {
        const decoded = yield* runtime.fromPromise(async () =>
          declaration.context["~standard"].validate(request.input),
        );
        if (decoded.issues) {
          throw new Error("Invalid stored tool interaction input");
        }
        const base = {
          id: JSON.stringify([child.id, entry.id]),
          execution: child.id,
          root,
          program: detail.state.program,
          effect: request.effect,
          input: decoded.value,
        };
        const outcome = entry.outcome as
          | { ok: boolean; value?: { ok: boolean; value?: unknown } }
          | undefined;
        if (outcome?.ok && outcome.value?.ok) {
          result.push({ ...base, state: "answered", value: outcome.value.value });
        } else if (
          detail.state.status === "running" &&
          detail.state.pending?.id === entry.id &&
          detail.state.interaction?.state === "waiting"
        ) {
          result.push({ ...base, state: "open", grant: detail.state.interaction.grant });
        } else {
          result.push({
            ...base,
            state: detail.state.status === "cancelled" ? "cancelled" : "blocked",
          });
        }
      }
      const links = yield* child.readChildren(entry.id);
      for (const link of links) {
        const descendant = yield* child.openChild(link.childId);
        const nested = yield* questions(descendant);
        result.push(...nested);
      }
    }
    return result;
  }
  for (const entry of records) {
    const record = program.decode(entry);
    if (record?.kind === "sample" && record.sample) {
      for (const [index, content] of record.sample.response.message.content.entries()) {
        const id = JSON.stringify([root, entry.id, index]);
        if (content.type === "text" && content.text) {
          parts.push({ type: "text", id, text: content.text });
        }
        if (content.type === "tool-call") {
          const part: Extract<ChatTurnPartView, { type: "tool" }> = {
            type: "tool",
            id,
            name: content.toolCall.name,
            status: "running",
            questions: [],
            result: null,
          };
          parts.push(part);
          calls.set(content.toolCall.id, part);
        }
      }
    }
    if (record?.kind === "tools") {
      const links = yield* reader.readChildren(entry.id);
      if (links.length && links.length !== record.calls.length) {
        throw new Error("Tool batch cardinality mismatch");
      }
      for (const [index, link] of links.entries()) {
        const part = calls.get(record.calls[index]!.id);
        if (!part) {
          throw new Error("Missing recorded tool call");
        }
        const child = yield* reader.openChild(link.childId);
        const detail = yield* child.read();
        parts[parts.indexOf(part)] = {
          ...part,
          status: detail.status,
          result: detail.status === "completed" ? detail.value : null,
          questions: yield* questions(child),
        };
      }
    }
  }
  return { execution: root, prompt, status: state.status, parts };
}
