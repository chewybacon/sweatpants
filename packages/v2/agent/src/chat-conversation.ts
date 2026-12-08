import type { Runtime } from "@sweatpan.ts/runtime";
import type {
  ChatConversation,
  ChatConversationOptions,
  ChatConversationMethods,
} from "./contracts.ts";
import type { ToolInteraction } from "@sweatpan.ts/tools/internal";
import { readChatTurnView } from "./chat-turn-view.ts";

/** Coordinate a retained conversation. Callers own storage lifetime and authorization. */
export function createChatConversation<Y>(
  runtime: Runtime<Y>,
  options: ChatConversationOptions<Y>,
): ChatConversation<Y> {
  const { store, conversation, program } = options;
  function open(execution: string) {
    return store.openTurnJournal(conversation, execution, program.id);
  }
  return runtime.composition.createApi<ChatConversationMethods<Y>>(options.name, {
    *submit(input) {
      input = { command: input.command, prompt: input.prompt, after: input.after };
      if (!input.command.trim() || !input.prompt.trim()) {
        throw new Error("Empty conversation submission");
      }
      const row = yield* store.reserveTurn({
        ...input,
        conversation,
        program: program.id,
        *prepareInput(previous) {
          let history = [options.systemMessage] as readonly (typeof options.systemMessage)[];
          if (previous) {
            const journal = yield* open(previous.execution);
            const state = yield* journal.read();
            if (state.status !== "completed") {
              throw new Error("Previous turn is not completed");
            }
            history = state.value.history;
          }
          return { history, prompt: input.prompt };
        },
      });
      const journal = yield* open(row.execution);
      yield* journal.admit(row.program, row.input);
      yield* options.bindTurn(journal).run();
      return { execution: row.execution, ordinal: row.ordinal };
    },
    *answer(input) {
      const journal = yield* open(input.root);
      const turn = options.bindTurn(journal);
      yield* turn.answer(
        { execution: input.execution, grant: input.grant },
        { ok: true, value: input.value },
      );
      yield* turn.run();
    },
    *decline(input) {
      const journal = yield* open(input.root);
      const turn = options.bindTurn(journal);
      yield* turn.answer(
        { execution: input.execution, grant: input.grant },
        { ok: false, error: input.error },
      );
      yield* turn.run();
    },
    *continue(root) {
      const journal = yield* open(root);
      yield* options.bindTurn(journal).run();
    },
    *interactions(root) {
      const journal = yield* open(root);
      const turn = options.bindTurn(journal);
      const subscription = yield* turn.interactions();
      const items: ToolInteraction[] = [];
      while (true) {
        const next = yield* subscription.next();
        if (next.done) {
          return items;
        }
        items.push(next.value);
      }
    },
    *read() {
      const rows = yield* store.listTurns(conversation);
      const turns = [];
      for (const row of rows) {
        const reader = yield* open(row.execution);
        const turn = yield* readChatTurnView(runtime, {
          program,
          root: row.execution,
          prompt: row.prompt,
          command: row.command,
          reader,
          tools: options.tools,
        });
        turns.push(turn);
      }
      return { thread: options.thread, latest: rows.at(-1)?.execution ?? null, turns };
    },
  });
}
