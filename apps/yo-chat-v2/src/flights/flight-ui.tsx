import { useState } from "react";
import * as stylex from "@stylexjs/stylex";
import { defineToolUI, type InteractionSummaryProps } from "@sweatpan.tsx/chat";
import { Button } from "@astryxdesign/core/Button";
import { HStack } from "@astryxdesign/core/HStack";
import { VStack } from "@astryxdesign/core/VStack";
import { Grid } from "@astryxdesign/core/Grid";
import { Divider } from "@astryxdesign/core/Divider";
import { Text } from "@astryxdesign/core/Text";
import {
  bookFlightContract,
  type pickFlight,
  type pickSeat,
  type Flight,
  type FlightChoice,
  type Route,
  type SeatChoice,
  type SeatMap,
} from "./contracts.ts";

const styles = stylex.create({
  seat: {
    width: "clamp(var(--spacing-7), 6vw, var(--spacing-9))",
    height: "clamp(var(--spacing-7), 6vw, var(--spacing-9))",
    minWidth: 0,
    paddingInline: 0,
    paddingBlock: 0,
    borderWidth: "var(--border-width)",
    borderStyle: "solid",
    borderColor: "var(--color-border-emphasized)",
  },
  unavailable: {
    borderColor: "var(--color-border)",
    borderStyle: "dashed",
    backgroundColor: "var(--color-background-muted)",
  },
  selected: {
    borderColor: "var(--color-text-accent)",
  },
  confirm: {
    position: "sticky",
    bottom: 0,
    backgroundColor: "var(--color-background-card)",
    paddingBlock: "var(--spacing-3)",
    zIndex: 1,
    borderTopWidth: "var(--border-width)",
    borderTopStyle: "solid",
    borderTopColor: "var(--color-border)",
  },
  cabin: {
    marginInline: "auto",
    backgroundColor: "var(--color-background-body)",
    borderRadius: "var(--spacing-6)",
    borderWidth: "var(--border-width)",
    borderStyle: "solid",
    borderColor: "var(--color-border)",
  },
});

function FlightList({
  route,
  flights,
  isDisabled,
  onRespond,
}: {
  readonly route: Route;
  readonly flights: readonly Flight[];
  readonly isDisabled?: boolean;
  readonly onRespond: (choice: FlightChoice) => void;
}) {
  return (
    <VStack gap={5}>
      <VStack gap={2}>
        <Text type="supporting" color="accent" weight="semibold">
          STEP 1 OF 2 · FLIGHT
        </Text>
        <Text type="large" weight="semibold">
          {route.from} → {route.destination}
        </Text>
        <Text color="secondary">
          {flights.length} {flights.length === 1 ? "flight" : "flights"}. Choose the departure that
          suits you.
        </Text>
      </VStack>
      {flights.map((flight, index) => (
        <VStack key={flight.id} gap={4}>
          {index > 0 && <Divider />}
          <HStack gap={4} justify="between" align="center" wrap="wrap">
            <VStack gap={1}>
              <Text type="large" weight="semibold">
                {flight.departure} → {flight.arrival}
              </Text>
              <Text>{flight.airline}</Text>
              <Text type="supporting">
                {flight.flightNumber} · {flight.duration}
              </Text>
            </VStack>
            <VStack gap={2} align="end">
              <Text type="large" weight="bold">
                ${flight.price}
              </Text>
              <Button
                label={`Choose ${flight.flightNumber}`}
                isDisabled={isDisabled}
                onClick={() => onRespond({ flightId: flight.id })}
              >
                Select
              </Button>
            </VStack>
          </HStack>
        </VStack>
      ))}
    </VStack>
  );
}

function FlightSummary(props: InteractionSummaryProps<typeof pickFlight>) {
  if (props.phase !== "sending" && props.phase !== "unconfirmed" && props.phase !== "replied") {
    return null;
  }
  const { input, value: flight, phase } = props;
  return (
    <VStack gap={2}>
      <HStack gap={2} justify="between" wrap="wrap">
        <Text color="accent" weight="semibold">
          ✓ Flight selected: {flight.flightNumber}
        </Text>
        <Text weight="semibold">${flight.price}</Text>
      </HStack>
      <Text>
        {input.route.from} → {input.route.destination}
      </Text>
      <Text color="secondary">
        {flight.airline} · {flight.departure}–{flight.arrival} · {flight.duration}
      </Text>
      {phase === "sending" && <Text role="status">Confirming your flight…</Text>}
      {phase === "unconfirmed" && <Text role="status">Flight choice unconfirmed</Text>}
      <Divider />
    </VStack>
  );
}

function seatPositionLabel(seat: string | undefined) {
  return seat === "A" || seat === "F"
    ? "Window"
    : seat === "C" || seat === "D"
      ? "Aisle"
      : "Middle";
}

function SeatPicker({
  seatMap,
  isDisabled,
  onRespond,
}: {
  readonly seatMap: SeatMap;
  readonly isDisabled?: boolean;
  readonly onRespond: (choice: SeatChoice) => void;
}) {
  const [selected, setSelected] = useState<SeatChoice>();
  const code = selected ? `${selected.row}${selected.seat}` : undefined;
  const position = seatPositionLabel(selected?.seat);
  const groups = [seatMap.seatsPerRow.slice(0, 3), seatMap.seatsPerRow.slice(3)];
  return (
    <VStack gap={4}>
      <VStack gap={2}>
        <Text type="supporting" color="accent" weight="semibold">
          STEP 2 OF 2 · SEAT
        </Text>
        <Text type="large" weight="semibold">
          Find your spot on board
        </Text>
        <Text color="secondary">Select a seat, then confirm your simulated booking.</Text>
      </VStack>
      <HStack gap={4} wrap="wrap" aria-label="Seat legend">
        <Text type="supporting" color="primary">
          □ Available
        </Text>
        <Text type="supporting" color="accent">
          ✓ Selected
        </Text>
        <Text type="supporting">× Unavailable</Text>
      </HStack>
      <VStack
        gap={3}
        align="center"
        padding={3}
        maxWidth="calc(var(--spacing-10) * 12)"
        width="100%"
        xstyle={styles.cabin}
      >
        <Text type="supporting" color="secondary">
          FRONT OF CABIN ↑
        </Text>
        <HStack gap={1} align="center" aria-hidden="true">
          <VStack width="clamp(var(--spacing-7), 6vw, var(--spacing-9))" />
          {groups.map((letters, group) => (
            <HStack key={group} gap={1}>
              {group === 1 && <VStack width="var(--spacing-4)" />}
              <Grid columns={3} gap={1}>
                {letters.map((letter) => (
                  <VStack
                    key={letter}
                    width="clamp(var(--spacing-7), 6vw, var(--spacing-9))"
                    align="center"
                  >
                    <Text type="supporting">{letter}</Text>
                  </VStack>
                ))}
              </Grid>
            </HStack>
          ))}
        </HStack>
        <VStack gap={1} aria-label="Seat map">
          {Array.from({ length: seatMap.rows }, (_, index) => index + 1).map((row) => (
            <HStack key={row} gap={1} align="center">
              <VStack width="clamp(var(--spacing-7), 6vw, var(--spacing-9))" align="center">
                <Text type="supporting">{row}</Text>
              </VStack>
              {groups.map((letters, group) => (
                <HStack key={group} gap={1}>
                  {group === 1 && <VStack width="var(--spacing-4)" />}
                  <Grid columns={3} gap={1}>
                    {letters.map((seat) => {
                      const seatCode = `${row}${seat}`;
                      const taken = seatMap.taken.includes(seatCode);
                      const chosen = code === seatCode;
                      return (
                        <Button
                          key={seat}
                          label={`${seatCode}${taken ? " unavailable" : ""}`}
                          aria-pressed={chosen}
                          variant={chosen ? "primary" : "secondary"}
                          isDisabled={isDisabled || taken}
                          xstyle={[
                            styles.seat,
                            taken && styles.unavailable,
                            chosen && styles.selected,
                          ]}
                          onClick={() => setSelected({ row, seat })}
                        >
                          {taken ? "×" : chosen ? "✓" : "\u00a0"}
                        </Button>
                      );
                    })}
                  </Grid>
                </HStack>
              ))}
            </HStack>
          ))}
        </VStack>
      </VStack>
      <HStack justify="between" align="center" wrap="wrap" gap={3} xstyle={styles.confirm}>
        <VStack gap={1}>
          <Text weight="semibold">{code ? `Seat ${code} · ${position}` : "Choose your seat"}</Text>
          <Text type="supporting">No payment · demo ticket only</Text>
        </VStack>
        <Button
          label={code ? `Confirm seat ${code}` : "Confirm seat"}
          variant="primary"
          isDisabled={isDisabled || !selected}
          onClick={() => {
            if (selected && !isDisabled) {
              onRespond(selected);
            }
          }}
        />
      </HStack>
    </VStack>
  );
}

function SeatSummary(props: InteractionSummaryProps<typeof pickSeat>) {
  if (props.phase !== "sending" && props.phase !== "unconfirmed" && props.phase !== "replied") {
    return null;
  }
  const { input, value: code, phase } = props;
  return (
    <HStack justify="between" align="center" gap={3} wrap="wrap">
      <VStack gap={1}>
        <Text color="accent" weight="semibold">
          ✓ Seat selected: {code}
        </Text>
        <Text color="secondary">
          {seatPositionLabel(code.slice(-1))} seat · {input.flight.flightNumber}
        </Text>
      </VStack>
      {phase === "sending" && <Text role="status">Confirming booking…</Text>}
      {phase === "unconfirmed" && <Text role="status">Seat choice unconfirmed</Text>}
    </HStack>
  );
}

export const flightUI = defineToolUI(bookFlightContract, {
  copy: {
    label: false,
    working: "Searching flights…",
    waiting: "Your choices are saved as you go. Complete the step above to continue.",
    completed: "Demo booking recorded",
  },
  interactions: { pickFlight: FlightList, pickSeat: SeatPicker },
  summary: { pickFlight: FlightSummary, pickSeat: SeatSummary },
  result: ({ value }) => (
    <Text>
      {value.flight.airline} {value.flight.flightNumber} · Seat {value.seat} · {value.ticket}.{" "}
      {value.travelTip}
    </Text>
  ),
});
