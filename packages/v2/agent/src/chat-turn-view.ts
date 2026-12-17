import type { Operation } from "@standard-durability/core";
import type { JournalReader } from "@sweatpan.ts/durable";
import { readToolEvents } from "@sweatpan.ts/tools/internal";
import type {
  ChatToolChildView,
  ChatToolInvocationView,
  ChatToolPartView,
  ChatTurnPartView,
  ChatTurnView,
} from "@sweatpan.ts/chat";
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
  options: ReadChatTurnViewOptions<Y>,
): Operation<ChatTurnView, Y> {
  const { program, reader, root, prompt } = options;
  const { state, records } = yield* entries(reader);
  if (state.program !== program.id) {
    throw new Error("Wrong chat program");
  }
  const messages: { role: "assistant"; id: string; parts: ChatTurnPartView[] }[] = [];
  const calls = new Map<string, { parts: ChatTurnPartView[]; index: number; name: string }>();
  function* readToolPart(
    child: Reader<Y>,
    invocation: ChatToolInvocationView,
    name?: string,
  ): Operation<ChatToolPartView, Y> {
    const detail = yield* child.read();
    const contract = options.tools.find((tool) => tool.id === detail.program);
    const parts: ChatToolChildView[] = [];
    const events = yield* readToolEvents(child, detail, contract);
    for (const { id, interaction } of events) {
      if (interaction) {
        const target = {
          type: "interaction" as const,
          id,
          root,
          program: detail.program,
          execution: child.id,
        };
        // A delivery failure is not a domain decline. Keep host errors off the wire.
        if (interaction.state === "failed") {
          parts.push({
            ...target,
            effect: interaction.effect,
            input: interaction.input,
            state: "blocked",
          });
        } else {
          parts.push({ ...target, ...interaction });
        }
        continue;
      }
      const links = yield* child.readChildren(id);
      for (const link of links) {
        const descendant = yield* child.openChild(link.childId);
        parts.push(yield* readToolPart(descendant, { kind: "owned", execution: descendant.id }));
      }
    }
    const base = {
      type: "tool" as const,
      name: name ?? detail.program,
      program: detail.program,
      invocation,
      parts,
    };
    if (detail.status === "completed") {
      return { ...base, state: "completed", result: detail.value };
    }
    return { ...base, state: detail.status };
  }
  for (const entry of records) {
    const record = program.decode(entry);
    if (record?.kind === "sample" && record.sample) {
      const parts: ChatTurnPartView[] = [];
      const id = entry.id;
      messages.push({ role: "assistant", id, parts });
      for (const content of record.sample.response.message.content) {
        if (content.type === "text" && content.text) {
          parts.push({ type: "text", text: content.text });
        }
        if (content.type === "tool-call") {
          const index = parts.length;
          parts.push({
            type: "tool",
            name: content.toolCall.name,
            invocation: { kind: "model", callId: content.toolCall.id },
            state: "pending",
            parts: [],
          });
          calls.set(content.toolCall.id, { parts, index, name: content.toolCall.name });
        }
      }
    }
    if (record?.kind === "tools") {
      const links = yield* reader.readChildren(entry.id);
      if (links.length && links.length !== record.calls.length) {
        throw new Error("Tool batch cardinality mismatch");
      }
      for (const [index, link] of links.entries()) {
        const call = record.calls[index]!;
        const slot = calls.get(call.id);
        if (!slot) {
          throw new Error("Missing recorded tool call");
        }
        const child = yield* reader.openChild(link.childId);
        slot.parts[slot.index] = yield* readToolPart(
          child,
          { kind: "model", callId: call.id },
          slot.name,
        );
      }
    }
  }
  return { execution: root, prompt, status: state.status, command: options.command, messages };
}
