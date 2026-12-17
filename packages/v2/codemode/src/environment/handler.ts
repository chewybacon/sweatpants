import { z } from "zod";
import { portable, utf8 } from "@sweatpan.ts/core/portable";
import { JournalProgramMismatch } from "@sweatpan.ts/durable";
import { createCatalog } from "./catalog.ts";
import { advance } from "./advance.ts";
import { inspect, respond } from "./inspect.ts";
import {
  diagnostic,
  Fault,
  hostError,
  incompatible,
  invalid,
  type Admission,
  type Environment,
  type Journal,
  type Options,
} from "./types.ts";

const id = z.string().min(1);
const locator = z.strictObject({ runId: id });
const submission = z.strictObject({
  commandId: id,
  source: z.string(),
  input: z.unknown().optional(),
});
const cancel = locator.extend({ reason: id });
const reply = locator.extend({
  target: z.strictObject({ execution: id, program: id }),
  grant: z.strictObject({ requestId: id, resolutionId: id }),
  outcome: z.discriminatedUnion("ok", [
    z.strictObject({ ok: z.literal(true), value: z.json() }),
    z.strictObject({ ok: z.literal(false), error: z.json() }),
  ]),
});
function reject(
  code: string,
  message: string,
  hint = "Check the source and input, then submit again.",
): never {
  throw new Fault("rejected", diagnostic(code, message, hint));
}

function forbidden(): never {
  throw new Fault("forbidden", diagnostic("access-denied", "Access denied."));
}
function missing(): never {
  throw new Fault("not-found", diagnostic("not-found", "Run not found."));
}
function conflict(): never {
  throw new Fault("conflict", diagnostic("conflict", "Refresh the run or use a new command ID."));
}

async function read(request: Request, max: number, execute: boolean) {
  const reader = request.body?.getReader();
  try {
    if (!reader || request.method !== "POST") {
      throw new Error();
    }
    const chunks: Uint8Array[] = [];
    let count = 0;
    while (true) {
      const next = await reader.read();
      if (next.done) {
        break;
      }
      count += next.value.byteLength;
      if (count > max) {
        await reader.cancel();
        throw new Error();
      }
      chunks.push(next.value);
    }
    const data = new Uint8Array(count);
    let offset = 0;
    for (const chunk of chunks) {
      data.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return {
      body: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)) as unknown,
      bytes: count,
    };
  } catch {
    if (execute) {
      return reject("invalid-arguments", "Send a JSON submission within the request limit.");
    }
    return invalid();
  }
}

// A command owns its attempt, never the HTTP response body. The Node deployment
// has one owner. SQLite additionally fences admission and individual deliveries.
const advancing = new Set<string>();
export function createHandler<Y>(framework: Environment<Y>, options: Options) {
  const { runtime, storage, functions, hash, same } = framework;
  const viewTag = (snapshot: unknown) => '"' + hash(snapshot) + '"';
  const { limits, visible } = createCatalog(framework, options);
  const mode = framework.simulation ? "simulation" : "normal";
  if (options.mode !== undefined && options.mode !== mode) {
    throw new Error("Environment mode does not match the configured framework services.");
  }
  const { address } = framework;
  const program = address.program;
  const behavior = hash([
    // A closure can switch services without changing a single byte of source.
    // Without a trusted revision, only this environment can attest its bindings.
    options.revision?.trim() || crypto.randomUUID(),
    framework.implementation,
    functions.implementation,
  ]);

  return {
    async fetch(request: Request): Promise<Response> {
      let known: string | undefined;
      try {
        const access = options.access
          ? options.access(request)
          : { owner: "local", can: () => true };
        if (!access?.owner) {
          return forbidden();
        }
        const scope = hash([options.scope ?? "default", mode, access.owner]);
        const catalog = visible(access, scope);
        function revision(version: Admission["routing"]) {
          const evidence = [program, behavior, catalog.revision, options.language.fingerprint()];
          if (version === "owned/1") {
            return hash([...evidence, version, functions.routing ?? null]);
          }
          // The previous portable host used local authored children exclusively.
          // Only the original deployment can attest that convention.
          if (version === undefined && !functions.routing && options.revision?.trim()) {
            return hash(evidence);
          }
          return undefined;
        }
        const op = new URL(request.url).pathname.split("/").at(-1);
        const execute = op === "execute";
        // Keep a fixed transport ceiling for old receipts after limits tighten.
        const { body, bytes } = await read(
          request,
          execute || op === "respond"
            ? Math.max(limits.requestBytes, 8 * 1024 * 1024)
            : limits.requestBytes,
          execute,
        );
        if (op === "discover" || op === "describe" || op === "profile") {
          if (!access.can("catalog")) {
            return forbidden();
          }
          return Response.json(op === "profile" ? catalog.profile : catalog[op](body));
        }
        if (
          !execute &&
          op !== "read" &&
          op !== "respond" &&
          op !== "interactions" &&
          op !== "cancel" &&
          op !== "resume"
        ) {
          return invalid();
        }
        const submitted = execute ? submission.safeParse(body) : undefined;
        if (submitted && !submitted.success) {
          return reject(
            "invalid-arguments",
            "Expected commandId, program source and optional JSON input.",
          );
        }
        const command = submitted?.data;
        const located = (op === "respond" ? reply : op === "cancel" ? cancel : locator).safeParse(
          body,
        );
        const runId = command ? address.forCommand(scope, command.commandId) : located.data?.runId;
        if (!runId) {
          return invalid();
        }
        if (!access.can(op, runId) || !access.can("read", runId)) {
          return forbidden();
        }
        if (!address.valid(runId)) {
          return missing();
        }
        const result = await runtime.start(function* () {
          const store = yield* storage.acquire(runId, program);
          const journal = store.open() as Journal<Y>;
          const existing = yield* journal.read();
          let admitted = existing.admission?.input as Admission | undefined;
          let duplicate = false;
          if (command) {
            const { commandId, source } = command;
            const input = command.input ?? null;
            if (!admitted) {
              if (bytes > limits.requestBytes) {
                return reject("limit", "Reduce the encoded request size.");
              }
              if (!utf8(source) || !utf8(commandId) || !portable(input)) {
                return reject("invalid-arguments", "Use portable UTF-8 JSON values.");
              }
              const error = yield* catalog.bindings.validate(runtime, source, input);
              if (error) {
                throw new Fault("rejected", error);
              }
              const value: Admission = {
                scope,
                source,
                input,
                commandId,
                routing: "owned/1",
                revision: revision("owned/1")!,
              };
              const bound = yield* store.resolve({
                mode: "create-only",
                input: { supplied: true, value },
              });
              if (bound.ok) {
                admitted = value;
              } else if (bound.code === "EXISTS") {
                admitted = (yield* journal.read()).admission?.input as Admission;
                duplicate = true;
              } else {
                return conflict();
              }
            } else {
              duplicate = true;
            }
            if (
              !admitted ||
              admitted.commandId !== commandId ||
              admitted.source !== source ||
              !same(input, admitted.input)
            ) {
              return conflict();
            }
          }
          if (
            !admitted ||
            admitted.scope !== scope ||
            runId !== address.forCommand(scope, admitted.commandId)
          ) {
            return missing();
          }
          known = runId;
          const pinned = admitted;
          let stop: ReturnType<typeof diagnostic> | undefined;
          try {
            if (!pinned.revision || pinned.revision !== revision(pinned.routing)) {
              stop = incompatible;
            }
          } catch {
            stop = hostError;
          }
          const observe = (busy: boolean, obstacle = stop) =>
            inspect(journal, framework, pinned, mode, access, busy, obstacle);
          const receipt = { commandId: pinned.commandId, runId };
          const busy = advancing.has(runId);
          if (duplicate || op === "read" || op === "interactions") {
            const view = yield* observe(busy);
            if (duplicate) {
              return { receipt, duplicate, snapshot: view.snapshot };
            }
            if (op === "interactions" && !access.can("respond", runId)) {
              return forbidden();
            }
            return op === "interactions" ? view.interactions : view.snapshot;
          }
          if (op === "respond") {
            const { target, grant, outcome } = reply.parse(body);
            if (!access.can("interactions", runId)) {
              return forbidden();
            }
            const before = yield* observe(busy);
            const repeated = yield* respond(
              framework,
              journal,
              before,
              { target, grant, outcome },
              bytes,
              limits.requestBytes,
            );
            if (
              repeated ||
              busy ||
              advancing.has(runId) ||
              before.snapshot.state === "stopped" ||
              !access.can("resume", runId)
            ) {
              return {
                accepted: true,
                duplicate: repeated,
                snapshot: (yield* observe(advancing.has(runId))).snapshot,
              };
            }
          } else if (busy) {
            return conflict();
          }
          advancing.add(runId);
          try {
            const before = yield* observe(false);
            const { snapshot } = before;
            const expected = request.headers.get("if-match");
            if (
              (op === "resume" || op === "cancel") &&
              expected !== null &&
              expected !== viewTag(snapshot)
            ) {
              return conflict();
            }
            if (op === "resume" && !snapshot.actions.includes("resume")) {
              return snapshot;
            }
            if (op === "cancel") {
              if (!snapshot.actions.includes("cancel")) {
                return snapshot;
              }
              const current = yield* journal.read();
              if (current.status !== "running" || !current.pending) {
                return conflict();
              }
              yield* journal.cancellation.request(current.pending.id, cancel.parse(body).reason);
            }
            const obstacle = yield* runtime.composition.catchError(
              function* () {
                const step = yield* advance(
                  framework,
                  journal,
                  program,
                  pinned,
                  catalog,
                  access,
                  options,
                );
                return step.state === "yielded" || step.state === "invalidated"
                  ? hostError
                  : undefined;
              },
              function* (error) {
                if (error instanceof Fault) {
                  return error.diagnostic;
                }
                return options.language.failure(error) ?? hostError;
              },
            );
            const after = (yield* observe(false, obstacle)).snapshot;
            if (execute) {
              return { receipt, duplicate: false, snapshot: after };
            }
            if (op === "respond") {
              return { accepted: true, duplicate: false, snapshot: after };
            }
            return after;
          } finally {
            advancing.delete(runId);
          }
        }).result;
        const response = Response.json(result);
        if (!Array.isArray(result)) {
          const view = "snapshot" in result ? result.snapshot : result;
          response.headers.set("etag", viewTag(view));
        }
        return response;
      } catch (error) {
        const fault =
          error instanceof Fault
            ? error
            : error instanceof JournalProgramMismatch
              ? new Fault("not-found", diagnostic("not-found", "Run not found."))
              : new Fault("host-error", hostError);
        const status = {
          rejected: 400,
          invalid: 400,
          "not-found": 404,
          forbidden: 403,
          conflict: 409,
          stale: 409,
          "host-error": 500,
        }[fault.kind];
        return Response.json(
          { kind: fault.kind, diagnostic: fault.diagnostic, runId: known },
          { status },
        );
      }
    },
  };
}
