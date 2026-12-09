import { randomInt } from "node:crypto";
import { implementTool } from "@sweatpan.ts/agent";
import { skillCheck } from "../tools/skill-check.ts";

/** Exhaustive capability implementation for `skillCheck`'s server-authoritative d20 roll. */
export function createDiceEffects(roll = () => randomInt(1, 21)) {
  return implementTool(skillCheck, {
    rollD20: () => roll(),
  });
}

export const installDice = createDiceEffects();
