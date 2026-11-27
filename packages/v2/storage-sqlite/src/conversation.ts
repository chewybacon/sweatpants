import type { ChatConversationStore, ChatConversationTurnRecord } from "@sweatpan.ts/chat-host";
import type { ChatLoopResult } from "@sweatpan.ts/chat";
import type { CapabilityRequest } from "@sweatpan.ts/core";
import type { SqliteConversationStoreOptions, SqliteRow } from "./contracts.ts";
import { createSqliteJournalStore } from "./journal.ts";

/** Compare portable structured values without depending on a platform codec's byte ordering. */
function equal(a: unknown, b: unknown, seen = new Map<object, object>()): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (!a || !b || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) {
    return false;
  }
  if (seen.has(a)) {
    return seen.get(a) === b;
  }
  seen.set(a, b);
  if (a instanceof Date && b instanceof Date) {
    return Object.is(a.getTime(), b.getTime());
  }
  if (a instanceof RegExp && b instanceof RegExp) {
    return a.source === b.source && a.flags === b.flags;
  }
  if (a instanceof ArrayBuffer && b instanceof ArrayBuffer) {
    return equal(new Uint8Array(a), new Uint8Array(b), seen);
  }
  if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) {
    if (a.byteLength !== b.byteLength) {
      return false;
    }
    const left = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    const right = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    return left.every((value, index) => value === right[index]);
  }
  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) {
      return false;
    }
    const remaining = [...b.entries()];
    return [...a.entries()].every(([key, value]) => {
      const index = remaining.findIndex(([otherKey, otherValue]) => {
        const branch = new Map(seen);
        return equal(key, otherKey, branch) && equal(value, otherValue, branch);
      });
      if (index < 0) {
        return false;
      }
      remaining.splice(index, 1);
      return true;
    });
  }
  if (a instanceof Set && b instanceof Set) {
    if (a.size !== b.size) {
      return false;
    }
    const remaining = [...b];
    return [...a].every((value) => {
      const index = remaining.findIndex((other) => equal(value, other, new Map(seen)));
      if (index < 0) {
        return false;
      }
      remaining.splice(index, 1);
      return true;
    });
  }
  if (Array.isArray(a) && Array.isArray(b) && a.length !== b.length) {
    return false;
  }
  if (
    !Array.isArray(a) &&
    Object.getPrototypeOf(a) !== Object.prototype &&
    Object.getPrototypeOf(a) !== null
  ) {
    throw new Error("Unsupported conversation journal value");
  }
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(b, key) &&
        equal((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], seen),
    )
  );
}

/** Atomic synchronous reservation; input preparation and journal admission remain outside transactions. */
export function createSqliteConversationStore<Y>(
  options: SqliteConversationStoreOptions,
): ChatConversationStore<Y> {
  const { connection: db, serializer } = options;
  db.exec(`CREATE TABLE IF NOT EXISTS chat_turns (
    conversation TEXT NOT NULL, ordinal INTEGER NOT NULL, command TEXT NOT NULL,
    execution TEXT NOT NULL UNIQUE, prompt TEXT NOT NULL, previous TEXT,
    input BLOB NOT NULL, program TEXT NOT NULL, format TEXT NOT NULL,
    PRIMARY KEY (conversation, ordinal), UNIQUE (conversation, command)
  )`);
  function decode(row: SqliteRow | undefined): ChatConversationTurnRecord | undefined {
    if (!row) {
      return undefined;
    }
    if (row.format !== serializer.format) {
      throw new Error("Unsupported stored serialization format");
    }
    return {
      execution: row.execution as string,
      program: row.program as string,
      ordinal: row.ordinal as number,
      command: row.command as string,
      prompt: row.prompt as string,
      previous: row.previous as string | null,
      input: serializer.decode(
        row.input instanceof ArrayBuffer ? new Uint8Array(row.input) : (row.input as Uint8Array),
      ),
    };
  }
  function latest(conversation: string) {
    return decode(
      db.get(
        "SELECT * FROM chat_turns WHERE conversation = ? ORDER BY ordinal DESC LIMIT 1",
        conversation,
      ),
    );
  }
  return {
    *reserveTurn(request) {
      const { conversation, command, prompt, after, program } = request;
      function existing() {
        const row = decode(
          db.get(
            "SELECT * FROM chat_turns WHERE conversation = ? AND command = ?",
            conversation,
            command,
          ),
        );
        if (row && (row.prompt !== prompt || row.previous !== after || row.program !== program)) {
          throw new Error("Submission ID reused with different input");
        }
        return row;
      }
      const retained = existing();
      if (retained) {
        return retained;
      }
      const previous = latest(conversation);
      if ((previous?.execution ?? null) !== after) {
        throw new Error("Stale conversation predecessor");
      }
      const prepared = yield* request.prepareInput(previous);
      const input = serializer.encode(prepared);
      return db.transaction(() => {
        const concurrent = existing();
        if (concurrent) {
          return concurrent;
        }
        const current = latest(conversation);
        if ((current?.execution ?? null) !== after) {
          throw new Error("Stale conversation predecessor");
        }
        const execution = JSON.stringify([conversation, command]);
        const ordinal = (current?.ordinal ?? 0) + 1;
        db.run(
          "INSERT INTO chat_turns VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          conversation,
          ordinal,
          command,
          execution,
          prompt,
          after,
          input,
          program,
          serializer.format,
        );
        return {
          execution,
          ordinal,
          command,
          prompt,
          previous: after,
          program,
          input: serializer.decode(input),
        };
      });
    },
    *listTurns(conversation) {
      return db.all(
        "SELECT execution, ordinal, command, prompt FROM chat_turns WHERE conversation = ? ORDER BY ordinal",
        conversation,
      ) as unknown as Pick<
        ChatConversationTurnRecord,
        "execution" | "ordinal" | "command" | "prompt"
      >[];
    },
    *openTurnJournal(conversation, execution, program) {
      const row = db.get(
        "SELECT program FROM chat_turns WHERE conversation = ? AND execution = ?",
        conversation,
        execution,
      );
      if (!row) {
        throw new Error("Execution outside this conversation");
      }
      if (row.program !== program) {
        throw new Error("Unavailable conversation program");
      }
      return createSqliteJournalStore<
        ChatLoopResult,
        CapabilityRequest,
        unknown,
        string,
        unknown,
        Y
      >({
        connection: db,
        id: execution,
        program,
        equals: equal,
        serialization: {
          *resolve() {
            return serializer;
          },
        },
      }).open();
    },
  };
}
