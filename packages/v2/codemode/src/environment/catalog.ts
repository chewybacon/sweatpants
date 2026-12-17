import { z } from "zod";
import type { Description, Page } from "../playground.ts";
import { invalid, type Access, type Environment, type Limits, type Options } from "./types.ts";

export function createCatalog<Y>({ functions, hash }: Environment<Y>, options: Options) {
  const limits: Limits = {
    requestBytes: 1024 * 1024,
    pageSize: 25,
    batchSize: 25,
    body: 100,
    cleanup: 20,
    ...options.limits,
  };
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error("Invalid limit: " + key);
    }
  }

  const language = options.language;
  const entries = new Map(
    functions.entries.map(({ id, revision, detail }) => [
      detail.name,
      { id, revision, detail: { ...detail, failure: language.failureConvention } },
    ]),
  );
  if (entries.size !== functions.entries.length) {
    throw new Error("Duplicate function name");
  }
  const names = [...entries.keys()].sort();
  function forCaller(access: Access, scope: string) {
    const visible = names.filter((name) => access.can("visible", name));
    const bindings = language.bind(visible);
    const profile = {
      language: language.language,
      operations: bindings.operations,
      limits: { ...bindings.limits, ...limits },
    };
    const revision = hash([
      scope,
      profile,
      bindings.identity,
      visible.map((name) => entries.get(name)),
    ]);
    function discover(input: unknown): Page {
      const parsed = z
        .strictObject({ query: z.string(), cursor: z.string().optional() })
        .safeParse(input);
      if (!parsed.success) {
        return invalid();
      }
      const { query, cursor } = parsed.data;
      const filtered = visible.filter((name) =>
        [name, entries.get(name)!.detail.description].some((text) =>
          text.toLowerCase().includes(query.toLowerCase()),
        ),
      );
      const token = (start: number) => hash([revision, query, start]);
      const start =
        cursor === undefined
          ? 0
          : filtered.findIndex((_, i) => i > 0 && i % limits.pageSize === 0 && token(i) === cursor);
      if (start < 0) {
        return invalid("invalid-cursor", "Start again without a cursor.");
      }
      const end = start + limits.pageSize;
      const items = filtered
        .slice(start, end)
        .map((name) => ({ name, summary: entries.get(name)!.detail.description }));
      return end < filtered.length ? { items, cursor: token(end) } : { items };
    }
    function describe(input: unknown): Description {
      const parsed = z
        .strictObject({ names: z.array(z.string()).max(limits.batchSize) })
        .safeParse(input);
      if (!parsed.success) {
        return invalid();
      }
      return {
        items: parsed.data.names.map((name) =>
          visible.includes(name) ? entries.get(name)!.detail : { name, unavailable: true },
        ),
      };
    }
    return {
      bindings,
      revision,
      discover,
      describe,
      profile,
      lookup: (name: string) =>
        visible.includes(name) && access.can("visible", name) ? entries.get(name)?.id : undefined,
    };
  }
  return { limits, visible: forCaller };
}
export type Catalog = ReturnType<ReturnType<typeof createCatalog>["visible"]>;
