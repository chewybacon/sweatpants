import { z } from "zod";
import { defineEffect } from "@sweatpan.ts/core";
import { defineTool, unwrap } from "@sweatpan.ts/tools";

export const issue = defineEffect({
  key: "tickets/issue",
  context: z.string(),
  response: z.string(),
});
const approve = defineEffect({
  key: "tickets/confirm",
  context: z.string(),
  response: z.object({ code: z.string().min(1) }),
  resolve: (_, reply) => reply.code.toLowerCase(),
});

const flight = z.object({ route: z.string() });
export const reserveSeat = defineTool("reserve-seat/1")
  .parameters(flight)
  .elicits({ chooseSeat: approve })
  .execute(
    function* ({ route }, ctx) {
      return yield* ctx.elicit.chooseSeat(route);
    },
    { result: "outcome" },
  );

export const bookFlight = defineTool("book-flight/1")
  .named("book")
  .parameters(flight)
  .capabilities({ reserveSeat, issue })
  .execute(function* (input, ctx) {
    const seat = yield* ctx.call.reserveSeat(input);
    if (!seat.ok) {
      return { declined: true as const };
    }
    const ticket = yield* unwrap(ctx.call.issue(input.route + ":" + seat.value));
    return { seat: seat.value, ticket };
  });

export const selectRoute = defineTool("route/1")
  .named("select-route")
  .parameters(z.string())
  .elicits({ approve })
  .execute(function* (route, ctx) {
    return yield* unwrap(ctx.elicit.approve(route));
  });

export const counts = { transforms: 0, outputs: 0, samples: 0 };

export const advise = defineTool("advise")
  .parameters(z.object({ prompt: z.string().transform((value) => value + "!") }))
  .samples()
  .decides()
  .elicits({ approve })
  .execute(function* ({ prompt }, ctx) {
    const tip = yield* ctx.sample({
      prompt,
      schema: z.object({
        text: z.string().refine((s) => {
          counts.samples++;
          return s.length > 0;
        }),
      }),
    });
    const decision = yield* ctx.decide({
      input: tip,
      question: {
        type: "bool",
        instructions: "Useful?",
        criteria: { true: "Helpful", false: "Irrelevant" },
      },
    });
    const code = yield* unwrap(ctx.elicit.approve(tip.text));
    return {
      code,
      text: tip.text,
      useful: decision.answer.type === "bool" && decision.answer.probability > 0.5,
    };
  });
export const issueTicket = defineTool("issue/1")
  .named("ticket")
  .description("Record an issued ticket.")
  .parameters(
    z.object({
      route: z.string().transform((route) => {
        counts.transforms++;
        return route + "!";
      }),
      bad: z.boolean().optional(),
    }),
  )
  .capabilities({ issue })
  .elicits({ approve })
  .output(
    z.object({
      id: z.string().refine((id) => {
        counts.outputs++;
        return id.startsWith("T-");
      }),
    }),
  )
  .execute(function* ({ route, bad }, ctx) {
    const code = yield* unwrap(ctx.elicit.approve(route));
    const id = yield* unwrap(ctx.call.issue(route + code));
    if (route === "wrong!") {
      return { id: 42 } as unknown as { id: string };
    }
    const ticket = { id, secret: true };
    return bad ? (ticket as { id: string }) : { id };
  });
export const arrange = defineTool("arrange")
  .parameters(z.string())
  .capabilities({ issueTicket })
  .execute(function* (route, ctx) {
    return yield* unwrap(ctx.call.issueTicket({ route }));
  });

export const echo = defineTool("echo")
  .parameters(
    z
      .object({ text: z.string().transform((t) => t.length) })
      .meta({ examples: [{ text: "hello" }], private: "PRIVATE METADATA" }),
  )
  .execute(function* ({ text }) {
    return text;
  });
const nestedForm = defineEffect({
  key: "form/nested/1",
  context: z.string(),
  response: z.object({ seat: z.object({ row: z.number() }) }),
});
export const nested = defineTool("nested")
  .parameters(z.object({ name: z.string() }))
  .elicits({ nestedForm })
  .execute(function* ({ name }, ctx) {
    return yield* unwrap(ctx.elicit.nestedForm(name));
  });

type Tree = { children: Tree[] };
export const recursive = defineTool("recursive")
  .parameters(z.string())
  .execute(function* () {
    return { children: [] } as Tree;
  });
export const badSchema = defineTool("badSchema")
  .parameters(z.string())
  .output(z.string())
  .execute(function* () {
    return 42;
  });
export const unknownResult = defineTool("unknownResult")
  .parameters(z.string())
  .execute(function* (value) {
    return value as unknown;
  });
export const explicit = defineTool("explicit")
  .parameters(z.string())
  .output(z.string().min(2))
  .execute(function* (value) {
    return value as unknown;
  });
export const broken = defineTool("broken")
  .parameters(z.string())
  .execute(function* (value) {
    if (value !== "ok") {
      throw new Error("PRIVATE EXCEPTION");
    }
    return value;
  });
export const data = defineTool("data")
  .parameters(z.string())
  .execute(function* (key) {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const cases: Record<string, unknown> = {
      cyclic,
      fn: () => 1,
      notFinite: Infinity,
      instance: new Date(),
      unsafe: 2 ** 53,
      extra: { id: "x", extra: 1 },
    };
    return cases[key] as { id: string } | number;
  });
