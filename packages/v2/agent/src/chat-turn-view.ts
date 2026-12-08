import type { Operation } from "@standard-durability/core";
import type { JournalReader } from "@sweatpan.ts/durable";
import type { CapabilityRequest } from "@sweatpan.ts/core";
import type { Runtime } from "@sweatpan.ts/runtime";
import type {
  ChatQuestionView,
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

function buildToolPart(
  name: string,
  invocation: ChatToolInvocationView,
  parts: ChatToolChildView[],
  detail: {
    readonly program: string;
    readonly status: "running" | "completed" | "cancelled";
    readonly value?: unknown;
  },
): ChatToolPartView {
  const base = { type: "tool" as const, name, program: detail.program, invocation, parts };
  if (detail.status === "completed") {
    return { ...base, state: "completed", result: detail.value };
  }
  if (detail.status === "cancelled") {
    return { ...base, state: "cancelled" };
  }
  return { ...base, state: "running" };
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
  const messages: { role: "assistant"; id: string; parts: ChatTurnPartView[] }[] = [];
  const calls = new Map<string, { parts: ChatTurnPartView[]; index: number; name: string }>();
  function* readToolChildren(child: Reader<Y>): Operation<ChatToolChildView[], Y> {
    const detail = yield* entries(child);
    const contract = options.tools.find((tool) => tool.id === detail.state.program);
    const children: ChatToolChildView[] = [];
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
          id: entry.id,
          execution: child.id,
          root,
          program: detail.state.program,
          effect: request.effect,
          input: decoded.value,
        };
        const outcome = entry.outcome as
          | { ok: boolean; value?: { ok: boolean; value?: unknown; error?: unknown } }
          | undefined;
        let question: ChatQuestionView;
        if (outcome?.ok && outcome.value?.ok) {
          question = { ...base, state: "answered", value: outcome.value.value };
        } else if (outcome?.ok && outcome.value && !outcome.value.ok) {
          question = { ...base, state: "declined", error: outcome.value.error };
        } else if (
          detail.state.status === "running" &&
          detail.state.pending?.id === entry.id &&
          detail.state.interaction?.state === "waiting"
        ) {
          question = { ...base, state: "open", grant: detail.state.interaction.grant };
        } else {
          question = {
            ...base,
            state: detail.state.status === "cancelled" ? "cancelled" : "blocked",
          };
        }
        children.push({ type: "interaction", question });
      }
      const links = yield* child.readChildren(entry.id);
      for (const link of links) {
        const descendant = yield* child.openChild(link.childId);
        const descendantState = yield* descendant.read();
        const nestedParts = yield* readToolChildren(descendant);
        children.push(
          buildToolPart(
            descendantState.program,
            { kind: "owned", execution: descendant.id },
            nestedParts,
            descendantState,
          ),
        );
      }
    }
    return children;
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
        const detail = yield* child.read();
        const nestedParts = yield* readToolChildren(child);
        slot.parts[slot.index] = buildToolPart(
          slot.name,
          { kind: "model", callId: call.id },
          nestedParts,
          detail,
        );
      }
    }
  }
  return { execution: root, prompt, status: state.status, command: options.command, messages };
}
