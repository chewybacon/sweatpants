import { declaredInteraction } from "./interaction-request.ts";
import type { JournalReader } from "@sweatpan.ts/durable";
import { createJournalTreeStream, type JournalTreeObservation } from "@sweatpan.ts/hosting";
import {
  createPullStream,
  type PullStreamScope,
  type Stream,
  type Subscription,
} from "@sweatpan.ts/runtime";
import type { ToolInteraction, ToolInteractionContract } from "./contracts/internal.ts";

/**
 * Pull-only authored-tool interaction discovery over persisted owned journals. One owner,
 * one subscription; early owner exit releases traversal. No Guest, producer task,
 * schema execution, answer authority or journal mutation. Reads are separate snapshots.
 * Missing/inconsistent waiting contracts fail the stream; earlier values remain partial.
 * Empty completion means no open submissions, not that all execution has finished.
 *
 * Each effect ID must name exactly one alias per program (declarations enforce this);
 * an ambiguous catalog rejects before emitting that interaction. Catalog/objects are
 * trusted assembly and must stay stable during traversal. Visibility, rendering and encoding belong to the caller.
 */
export function createToolInteractionStream<Y>(
  owner: PullStreamScope<Y>,
  root: JournalReader<unknown, unknown, unknown, unknown, unknown, Y>,
  contracts: ReadonlyMap<string, ToolInteractionContract>,
): Stream<ToolInteraction, void, Y> {
  return createPullStream<ToolInteraction, void, Y, Y>(owner, () => {
    let nodes: Subscription<JournalTreeObservation, void, Y> | undefined;
    const queued: ToolInteraction[] = [];
    return function* () {
      nodes ??= yield* createJournalTreeStream(owner, root);
      while (true) {
        if (queued.length) {
          return { done: false, value: queued.shift()! };
        }
        const next = yield* nodes.next();
        if (next.done) {
          return { done: true, value: undefined };
        }
        const node = next.value;
        const state = node.state;
        if (state.status !== "running") {
          continue;
        }
        for (const item of node.publications ?? []) {
          const { key, declaration } = declaredInteraction(
            node.program,
            contracts.get(node.program),
            item.request,
          );
          queued.push({
            execution: node.execution,
            program: node.program,
            parent: node.parent,
            revision: state.revision,
            grant: item.grant,
            key,
            declaration,
            input: item.request.input,
            context: item.context,
            blocking: item.blocking,
            scope: item.scope,
            cancellation: state.cancellation,
            cancellationRequested: state.cancellationRequested,
          });
        }
      }
    };
  });
}
