import { useEffect, useRef, useState } from "react";
import * as stylex from "@stylexjs/stylex";
import { defineToolUI } from "@sweatpan.tsx/chat";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { HStack } from "@astryxdesign/core/HStack";
import { Text } from "@astryxdesign/core/Text";
import { VStack } from "@astryxdesign/core/VStack";
import { skillCheck, type RollOutcome } from "../tools/skill-check.ts";

const styles = stylex.create({
  die: {
    width: "clamp(4.5rem, 12vw, 5.5rem)",
    height: "clamp(4.5rem, 12vw, 5.5rem)",
    borderRadius: "var(--spacing-4)",
    borderWidth: "var(--border-width)",
    borderStyle: "solid",
    borderColor: "var(--color-border-emphasized)",
    backgroundColor: "var(--color-background-body)",
  },
  dieSuccess: {
    borderColor: "var(--color-text-accent)",
  },
  dieCritical: {
    borderColor: "var(--color-text-accent)",
    backgroundColor: "var(--color-background-card)",
  },
});

const OUTCOME_COPY: Record<
  RollOutcome,
  { readonly label: string; readonly variant: "success" | "error" | "purple" | "red" }
> = {
  "critical-success": { label: "Critical Success", variant: "purple" },
  success: { label: "Success", variant: "success" },
  failure: { label: "Failure", variant: "error" },
  "critical-failure": { label: "Critical Failure", variant: "red" },
};

function formatModifier(modifier: number): string {
  return modifier >= 0 ? `+${modifier}` : `${modifier}`;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function CheckHeader({
  skill,
  dc,
  modifier,
}: {
  readonly skill: string;
  readonly dc: number;
  readonly modifier: number;
}) {
  return (
    <VStack gap={1} align="center">
      <Text type="supporting" color="accent" weight="semibold">
        {skill.toUpperCase()} CHECK
      </Text>
      <Text type="large" weight="semibold">
        Difficulty Class {dc}
      </Text>
      <Text type="supporting" color="secondary">
        Modifier {formatModifier(modifier)}
      </Text>
    </VStack>
  );
}

/** Step 1: Ready to roll — the server already recorded the roll, now the player triggers the theater. */
function ReadyToRoll({
  skill,
  dc,
  modifier,
  isDisabled,
  onRespond,
}: {
  readonly skill: string;
  readonly dc: number;
  readonly modifier: number;
  readonly isDisabled: boolean;
  readonly onRespond: (value: "roll") => void;
}) {
  return (
    <VStack gap={4} align="center" paddingBlock={2}>
      <CheckHeader skill={skill} dc={dc} modifier={modifier} />
      <VStack align="center" justify="center" xstyle={styles.die} aria-hidden="true">
        <Text type="large" weight="bold">
          d20
        </Text>
      </VStack>
      <Button
        label="Roll d20"
        variant="primary"
        size="lg"
        isDisabled={isDisabled}
        onClick={() => onRespond("roll")}
      />
    </VStack>
  );
}

const TUMBLE_FRAMES = 9;
const TUMBLE_MS = 75;

/** Step 2: Tumble through faces before landing on the server's authoritative roll. */
function RollingDie({
  skill,
  dc,
  modifier,
  roll,
  onRespond,
}: {
  readonly skill: string;
  readonly dc: number;
  readonly modifier: number;
  readonly roll: number;
  readonly onRespond: (value: "landed") => void;
}) {
  const [face, setFace] = useState(() => ((roll + 6) % 20) + 1);
  useEffect(() => {
    let step = 0;
    const timer = setInterval(() => {
      step += 1;
      if (step >= TUMBLE_FRAMES) {
        clearInterval(timer);
        setFace(roll);
        onRespond("landed");
        return;
      }
      // Deterministic tumble that never flashes the real roll early.
      const next = ((roll + step * 7) % 20) + 1;
      setFace(next === roll ? (next % 20) + 1 : next);
    }, TUMBLE_MS);
    return () => clearInterval(timer);
  }, [roll, onRespond]);

  return (
    <VStack gap={4} align="center" paddingBlock={2}>
      <CheckHeader skill={skill} dc={dc} modifier={modifier} />
      <VStack align="center" justify="center" xstyle={styles.die} aria-hidden="true">
        <Text type="large" weight="bold">
          {face}
        </Text>
      </VStack>
      <Text role="status" color="secondary">
        Rolling…
      </Text>
    </VStack>
  );
}

/** Step 3: Reveal the die face, modifier math, and outcome, then let the player continue. */
function RollReveal({
  skill,
  dc,
  modifier,
  roll,
  total,
  outcome,
  isDisabled,
  onRespond,
}: {
  readonly skill: string;
  readonly dc: number;
  readonly modifier: number;
  readonly roll: number;
  readonly total: number;
  readonly outcome: RollOutcome;
  readonly isDisabled: boolean;
  readonly onRespond: (value: { readonly acknowledged: true }) => void;
}) {
  const continueRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    continueRef.current?.focus();
  }, []);

  const meta = OUTCOME_COPY[outcome];
  const succeeded = outcome === "success" || outcome === "critical-success";
  return (
    <VStack gap={4} align="center" paddingBlock={2}>
      <CheckHeader skill={skill} dc={dc} modifier={modifier} />
      <VStack
        align="center"
        justify="center"
        xstyle={[
          styles.die,
          succeeded && styles.dieSuccess,
          outcome === "critical-success" && styles.dieCritical,
        ]}
        aria-hidden="true"
      >
        <Text type="large" weight="bold">
          {roll}
        </Text>
      </VStack>
      <VStack gap={2} align="center" role="status" aria-live="polite">
        <Text weight="semibold">
          {roll} {formatModifier(modifier)} = {total} vs DC {dc}
        </Text>
        <Badge label={meta.label} variant={meta.variant} />
      </VStack>
      <Button
        ref={continueRef}
        label="Continue"
        variant="primary"
        isDisabled={isDisabled}
        onClick={() => onRespond({ acknowledged: true })}
      />
    </VStack>
  );
}

function RollResultLine({
  skill,
  dc,
  modifier,
  roll,
  total,
  outcome,
  status,
}: {
  readonly skill: string;
  readonly dc: number;
  readonly modifier: number;
  readonly roll: number;
  readonly total: number;
  readonly outcome: RollOutcome;
  readonly status?: string;
}) {
  const meta = OUTCOME_COPY[outcome];
  return (
    <HStack justify="between" align="center" gap={3} wrap="wrap">
      <VStack gap={1}>
        <Text weight="semibold">
          {skill}: {total} (d20: {roll}, {formatModifier(modifier)}) vs DC {dc}
        </Text>
        {status && (
          <Text role="status" color="secondary">
            {status}
          </Text>
        )}
      </VStack>
      <Badge label={meta.label} variant={meta.variant} />
    </HStack>
  );
}

export const diceUI = defineToolUI(skillCheck, {
  copy: {
    label: "Skill check",
    working: "Preparing the roll…",
    completed: "Check resolved",
  },
  interactions: {
    /** Three-step client theater over one durable server roll via `yield* ctx.render(...)`. */
    *revealRoll(input, ctx) {
      yield* ctx.render(ReadyToRoll, {
        skill: input.skill,
        dc: input.dc,
        modifier: input.modifier,
      });
      if (!prefersReducedMotion()) {
        yield* ctx.render(RollingDie, {
          skill: input.skill,
          dc: input.dc,
          modifier: input.modifier,
          roll: input.roll,
        });
      }
      return yield* ctx.render(RollReveal, {
        skill: input.skill,
        dc: input.dc,
        modifier: input.modifier,
        roll: input.roll,
        total: input.total,
        outcome: input.outcome,
      });
    },
  },
  summary: {
    revealRoll: (props) => {
      if (props.phase === "sending" || props.phase === "unconfirmed") {
        return (
          <RollResultLine
            skill={props.input.skill}
            dc={props.input.dc}
            modifier={props.input.modifier}
            roll={props.input.roll}
            total={props.input.total}
            outcome={props.input.outcome}
            status={
              props.phase === "sending" ? "Confirming roll…" : "Roll acknowledgement unconfirmed"
            }
          />
        );
      }
      if (props.phase === "failed") {
        return <Text role="alert">{props.error ?? "Roll acknowledgement failed."}</Text>;
      }
      if (props.phase === "cancelled") {
        return <Text color="secondary">Skill check cancelled.</Text>;
      }
      return null;
    },
  },
  result: ({ value }) => (
    <RollResultLine
      skill={value.skill}
      dc={value.dc}
      modifier={value.modifier}
      roll={value.roll}
      total={value.total}
      outcome={value.outcome}
    />
  ),
});
