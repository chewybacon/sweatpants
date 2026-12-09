import type { OperationMiddleware } from "@standard-durability/core";
import type { StreamReaders } from "./contracts.ts";

/** Conceal resources outside this scope's allowed set. Install with readers.around().
 * Existing handles are not revoked. Missing and concealed resources look identical. */
export function restrictStreamReaders<Y>(
  allowed: ReadonlySet<string>,
): OperationMiddleware<StreamReaders<Y>> {
  const resources = new Set(allowed);
  return {
    *acquire([resource], next) {
      if (!resources.has(resource)) {
        return null;
      }
      return yield* next(resource);
    },
  };
}
