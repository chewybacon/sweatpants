import type { Composition } from "@standard-durability/core";
import type { StreamReaders, StreamReadersApi } from "./contracts.ts";

/** Select reader acquisition in the request scope. The driver never returns a writer. */
export function createStreamReaders<Y>(
  composition: Composition<Y>,
  name: string,
  driver: StreamReaders<Y>,
): StreamReadersApi<Y> {
  return composition.createApi<StreamReaders<Y>>(name, driver);
}
