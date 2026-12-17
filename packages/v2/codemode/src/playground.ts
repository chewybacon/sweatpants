/** JSON shared by the Node handler and browser. No runtime imports. */
import type { Json } from "@sweatpan.ts/core/portable";
import type { Diagnostic } from "@sweatpan.ts/codemode-runtime/program";
export type { Json, Diagnostic };
export type Mode = "normal" | "simulation";
export type Phase = "body" | "cleanup";
export type Snapshot = {
  runId: string;
  mode: Mode;
  source?: string;
  input?: Json;
  progress: { sequence: number; action: string; outcome: string }[];
  activeChildren: string[];
  waits: { child: string; tool: string; key: string; phase: Phase }[];
  cancellationReason?: string;
  actions: ("respond" | "resume" | "cancel")[];
} & (
  | { state: "pending" | "waiting" }
  | { state: "completed"; value: Json }
  | { state: "failed" | "stopped"; diagnostic: Diagnostic }
  | { state: "cancelled"; reason: string; failure?: Diagnostic }
);
export type Page = { items: { name: string; summary: string }[]; cursor?: string };
export type Description = {
  items: (
    | { name: string; unavailable: true }
    | {
        name: string;
        description: string;
        parameters: object;
        result: object;
        failure: string;
        examples?: Json[];
      }
  )[];
};
export type Interaction = {
  target: { program: string; execution: string };
  grant: { requestId: string; resolutionId: string };
  key: string;
  request: { effect: string; input: unknown };
};
export type Profile = { language: string; operations: string[]; limits: Record<string, number> };
