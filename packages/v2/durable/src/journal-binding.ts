import type { Operation } from "@standard-durability/core";
import type {
  Accepted,
  AttemptRevocation,
  ChildLink,
  AcceptedHistory,
  JournalRecords,
  JournalBackend,
  JournalBindingOptions,
  OwnedJournal,
  JournalReader,
  OwnedChildInteractions,
  OwnedChildOptions,
  OwnedChildrenOptions,
} from "./contracts.ts";
import type { ResourceRequest } from "./resource-contracts.ts";
import type { ChildBinding } from "./types.ts";
import { JournalAuthorityError, JournalProgramMismatch } from "./conflict.ts";
import { stageBindings } from "./bindings.ts";
import { createJournalCommands } from "./journal-commands.ts";
import { createJournalRecord, createJournalTree } from "./journal-tree.ts";

/** Bind typed journal capabilities to an adapter transaction port with fresh projection bindings. */
export function createJournalBinding<R, Q, V, E, S = unknown, Y = never>(
  options: JournalBindingOptions,
  backend: JournalBackend<Y>,
  identity: string,
): OwnedJournal<R, Q, V, E, S, Y> {
  const bindings = new Map<string, ChildBinding>();
  function bind<Result, Request, Value, Failure, State>(
    id: string,
    program: string,
  ): OwnedJournal<Result, Request, Value, Failure, State, Y> {
    function* invoke<T>(
      work: (
        tree: ReturnType<typeof createJournalTree<Y>>,
        records: JournalRecords<Y>,
      ) => Operation<T, Y>,
    ): Operation<T, Y> {
      return yield* backend.transact(function* (transaction) {
        const staged = yield* stageBindings(transaction, bindings);
        const raw = transaction.records;
        // Synthesize an unstarted root record in-memory when the root has not been persisted yet,
        // so backend.records.get can report absent roots honestly for atomic resolveRoot.
        const records: JournalRecords<Y> = {
          ...raw,
          *get(key) {
            const found = yield* raw.get(key);
            if (!found && key === identity) {
              return createJournalRecord(options.program);
            }
            return found;
          },
        };
        if ((yield* records.get(id))?.snapshot.program !== program) {
          throw new JournalProgramMismatch("Journal program mismatch");
        }
        const revocations: AttemptRevocation[] = [];
        if (options.revocations) {
          const producer = options.revocations;
          yield* transaction.onCommit(() => {
            for (const target of revocations) {
              producer.send({ execution: target.execution, grant: { ...target.grant } });
            }
          });
        }
        const tree = createJournalTree(options, records, staged, revocations);
        return yield* work(tree, records);
      });
    }
    function* command<T>(
      work: (
        journal: ReturnType<
          typeof createJournalCommands<Result, Request, Value, Failure, State, Y>
        >,
      ) => Operation<T, Y>,
    ): Operation<T, Y> {
      return yield* invoke((tree, records) =>
        work(
          createJournalCommands<Result, Request, Value, Failure, State, Y>(
            options,
            tree,
            records,
            id,
          ),
        ),
      );
    }
    function ownedLink(childId: string) {
      return invoke((_tree, records) => readOwnedLink(records, options.equals, id, childId));
    }
    function interactionBinding<CQ, CV, CE>(
      link: ChildLink,
    ): OwnedChildInteractions<CQ, CV, CE, Y> {
      const child = bind<unknown, CQ, CV, CE, unknown>(link.childId, link.program);
      return {
        link,
        journal: {
          id: child.id,
          responses: {
            request: child.resources.request,
            inspect: child.resources.inspect,
            resolve: child.resources.resolve,
          },
          interactions: {
            request: child.interactions.request,
            respond: child.interactions.respond,
          },
        },
      };
    }
    return {
      id,
      readSubmission(receipt) {
        return invoke(function* (_tree, records) {
          const entry = yield* records.accepted(id, receipt);
          const cmd = (entry?.request as ResourceRequest | undefined)?.resource;
          if (cmd?.kind !== "send") {
            return undefined;
          }
          const slot = (yield* records.request(id, cmd.ref.allocation))?.resource;
          if (
            !slot?.publication ||
            slot.submission !== receipt ||
            !options.equals(slot.ref, cmd.ref)
          ) {
            throw new Error("Missing submission evidence");
          }
          return {
            item: { ...slot.publication, blocking: !!slot.dependency && !slot.winner },
            winner: slot.winner,
            closed: slot.invalidated !== undefined || !!slot.release,
          };
        });
      },
      *readChildren(requestId) {
        return yield* invoke(function* (_tree, records) {
          const links = (yield* records.request(id, requestId))?.children ?? [];
          const verified: ChildLink[] = [];
          for (const link of links) {
            const owned = yield* readOwnedLink(records, options.equals, id, link.childId);
            if (owned.requestId !== requestId) {
              throw new Error("Inconsistent child boundary");
            }
            verified.push(owned);
          }
          return verified;
        });
      },
      *openChild(
        childId,
      ): Operation<JournalReader<unknown, unknown, unknown, unknown, unknown, Y>, Y> {
        const link = yield* ownedLink(childId);
        const child = bind<unknown, unknown, unknown, unknown, unknown>(childId, link.program);
        return {
          id: child.id,
          read: child.read,
          readSubmission: child.readSubmission,
          readChildren: child.readChildren,
          openChild: child.openChild,
        };
      },
      *openChildInteractions<CQ, CV, CE>(
        childId: string,
        expectedProgram: string,
      ): Operation<OwnedChildInteractions<CQ, CV, CE, Y>, Y> {
        const link = yield* ownedLink(childId);
        if (link.program !== expectedProgram) {
          throw new JournalProgramMismatch("Journal program mismatch");
        }
        return interactionBinding<CQ, CV, CE>(link);
      },
      *openDescendantInteractions(execution) {
        const link = yield* invoke(function* (_tree, records) {
          let current = execution;
          let leaf: ChildLink | undefined;
          const visited = new Set<string>();
          while (current !== id) {
            if (visited.has(current)) {
              throw new Error("Cyclic owned ancestry");
            }
            visited.add(current);
            const record = yield* records.get(current);
            if (!record?.parent) {
              throw new JournalAuthorityError(
                "outside-subtree",
                "Execution outside this owned subtree",
              );
            }
            const edge = yield* readOwnedLink(
              records,
              options.equals,
              record.parent.parentId,
              current,
            );
            leaf ??= edge;
            current = edge.parentId;
          }
          if (!leaf) {
            throw new Error("Owner is not its own descendant");
          }
          return leaf;
        });
        return interactionBinding<unknown, unknown, unknown>(link);
      },
      *admit(program, input) {
        return yield* command((journal) => journal.admit(program, input));
      },
      *read() {
        const snapshot = yield* command((journal) => journal.read());
        const end = Object.freeze({ ...snapshot.frontier });
        const history: AcceptedHistory<Request, Value, Failure, Y> = {
          end,
          *at(sequence) {
            return (yield* history.read(sequence, 1))[0];
          },
          *read(from, limit) {
            if (
              !Number.isSafeInteger(from) ||
              from < 0 ||
              !Number.isSafeInteger(limit) ||
              limit < 1
            ) {
              throw new Error("Invalid history range");
            }
            if (from >= end.position) {
              return [];
            }
            return (yield* backend.history(id, from, end.position, limit)) as readonly Accepted<
              Request,
              Value,
              Failure
            >[];
          },
        };
        return { ...snapshot, history };
      },
      *park(...args) {
        return yield* command((journal) => journal.park(...args));
      },
      *accept(...args) {
        return yield* command((journal) => journal.accept(...args));
      },
      *complete(...args) {
        return yield* command((journal) => journal.complete(...args));
      },
      attempts: {
        *begin(...args) {
          return yield* command((journal) => journal.attempts.begin(...args));
        },
        *settle(...args) {
          return yield* command((journal) => journal.attempts.settle(...args));
        },
      },
      attemptControl: {
        *inspect(...args) {
          return yield* command((journal) => journal.attemptControl.inspect(...args));
        },
        *invalidate(...args) {
          return yield* command((journal) => journal.attemptControl.invalidate(...args));
        },
      },
      resources: {
        request: (grant) => command((journal) => journal.resources.request(grant)),
        apply: (pending, context, authorize) =>
          command((journal) => journal.resources.apply(pending, context, authorize)),
        inspect: (candidate) => command((journal) => journal.resources.inspect(candidate)),
        resolve: (candidate, expected, outcome) =>
          command((journal) => journal.resources.resolve(candidate, expected, outcome)),
      },
      interactions: {
        *request(...args) {
          return yield* command((journal) => journal.interactions.request(...args));
        },
        *register(...args) {
          return yield* command((journal) => journal.interactions.register(...args));
        },
        *respond(...args) {
          return yield* command((journal) => journal.interactions.respond(...args));
        },
        *invalidate(...args) {
          return yield* command((journal) => journal.interactions.invalidate(...args));
        },
      },
      cancellation: {
        *request(...args) {
          return yield* command((journal) => journal.cancellation.request(...args));
        },
        *finish(...args) {
          return yield* command((journal) => journal.cancellation.finish(...args));
        },
      },
      *ensureChild<C, CQ, CV, CE, CS = unknown>(
        requestId: string,
        definition: OwnedChildOptions<C, Value, Failure>,
      ) {
        const outcome = definition.outcome;
        const links = yield* invoke((tree) =>
          tree.acquire(id, requestId, {
            pending: definition.pending,
            children: [definition],
            outcome: (values: readonly C[]) => outcome(values[0]!),
          }),
        );
        const link = links[0]!;
        return { link, journal: bind<C, CQ, CV, CE, CS>(link.childId, link.program) };
      },
      *ensureChildren<C, CQ, CV, CE, CS = unknown>(
        requestId: string,
        definition: OwnedChildrenOptions<C, Value, Failure>,
      ) {
        const links = yield* invoke((tree) => tree.acquire(id, requestId, definition));
        return links.map((link) => ({
          link,
          journal: bind<C, CQ, CV, CE, CS>(link.childId, link.program),
        }));
      },
    };
  }
  return bind<R, Q, V, E, S>(identity, options.program);
}

/** Verify both directions of one persisted edge in the caller's transaction. */
function* readOwnedLink<Y>(
  records: JournalRecords<Y>,
  equals: JournalBindingOptions["equals"],
  parentId: string,
  childId: string,
): Operation<ChildLink, Y> {
  const child = yield* records.get(childId);
  const link = child?.parent;
  if (!link || link.parentId !== parentId || link.childId !== childId) {
    throw new Error("Not a direct owned child");
  }
  const request = yield* records.request(parentId, link.requestId);
  const stored = request?.children?.find((entry) => entry.childId === childId);
  if (request?.boundary) {
    const parent = (yield* records.get(parentId))?.snapshot;
    // Historical links stay readable after settlement. Active links must
    // still be attached to the exact boundary witnessed at acquisition.
    if (
      !parent ||
      (child.snapshot.status === "running" &&
        (parent.status !== "running" ||
          !equals(parent.pending, request.boundary) ||
          !equals(parent.children, request.children)))
    ) {
      throw new Error("Incompatible active child ownership");
    }
  }
  if (
    !stored ||
    !equals(stored, link) ||
    (link.binding !== undefined && !request?.boundary) ||
    child.snapshot.program !== link.program
  ) {
    throw new Error("Inconsistent owned child link");
  }
  return link;
}
