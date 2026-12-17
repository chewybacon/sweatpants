import { z } from "zod";
import { defineEffect } from "@sweatpan.ts/core";
import { defineTool, unwrap } from "@sweatpan.ts/tools";

export const rollOutcome = z.enum(["critical-success", "success", "failure", "critical-failure"]);
export type RollOutcome = z.infer<typeof rollOutcome>;

export const checkInput = z.object({
  skill: z.string().min(1),
  dc: z.number().int().min(1).max(30),
  modifier: z.number().int().min(-10).max(20).default(0),
});
export type SkillCheckInput = z.infer<typeof checkInput>;

export const rollD20 = defineEffect({
  key: "yo-chat/dice/roll-d20/1",
  context: z.object({}),
  response: z.number().int().min(1).max(20),
});

export const revealRoll = defineEffect({
  key: "yo-chat/dice/reveal/1",
  context: z.object({
    skill: z.string(),
    dc: z.number().int(),
    modifier: z.number().int(),
    roll: z.number().int().min(1).max(20),
    total: z.number().int(),
    outcome: rollOutcome,
  }),
  response: z.object({ acknowledged: z.literal(true) }),
});

function classifyRoll(roll: number, total: number, dc: number): RollOutcome {
  if (roll === 20) {
    return "critical-success";
  }
  if (roll === 1) {
    return "critical-failure";
  }
  return total >= dc ? "success" : "failure";
}

/**
 * Single-file d20 skill check tool: the server owns the recorded d20 roll so reloads
 * cannot re-roll and the client cannot forge a 20; the browser drives the multi-step
 * roll animation via `yield* ctx.render(...)` and only acknowledges when ready.
 * Note: shipping the rolled value in `revealRoll` keeps the reveal to one durable
 * round-trip (anti-forgery and anti-reroll hold; anti-peek would require a second
 * elicitation before rolling).
 */
export const skillCheck = defineTool("yo-chat/dice/skill-check/1")
  .named("skill_check")
  .description(
    "Run a tabletop d20 skill check against a Difficulty Class (DC). The server rolls the die and the user plays the interactive roll reveal before continuing.",
  )
  .parameters(checkInput)
  .capabilities({ rollD20 })
  .elicits({ revealRoll })
  .execute(function* ({ skill, dc, modifier }, ctx) {
    const roll = yield* unwrap(ctx.call.rollD20({}));
    const total = roll + modifier;
    const outcome = classifyRoll(roll, total, dc);
    yield* unwrap(ctx.elicit.revealRoll({ skill, dc, modifier, roll, total, outcome }));
    return { skill, dc, modifier, roll, total, outcome };
  });
