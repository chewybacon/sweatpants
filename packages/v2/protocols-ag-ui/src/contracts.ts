import type {
  CustomEvent,
  ToolCallStartEvent,
  ToolCallArgsEvent,
  ToolCallEndEvent,
  ToolCallResultEvent,
  StepStartedEvent,
  StepFinishedEvent,
  StateSnapshotEvent,
  StateDeltaEvent,
  RunErrorEvent,
  RunFinishedEvent,
  RunStartedEvent,
  TextMessageContentEvent,
  TextMessageEndEvent,
  TextMessageStartEvent,
} from "@ag-ui/core";
import type { Operation } from "@standard-durability/core";
import type { StreamingRun } from "@sweatpan.ts/runtime";

/** Additional presentation events. Run lifecycle and streamed text remain adapter-owned. */
export type AgUiPresentationEvent =
  | ToolCallStartEvent
  | ToolCallArgsEvent
  | ToolCallEndEvent
  | ToolCallResultEvent
  | StepStartedEvent
  | StepFinishedEvent
  | StateSnapshotEvent
  | StateDeltaEvent;

/** Supported run/text/custom and extension projection. */
export type AgUiRunEvent<V> =
  | AgUiPresentationEvent
  | RunStartedEvent
  | RunFinishedEvent
  | (TextMessageStartEvent & { role: "assistant" })
  | TextMessageContentEvent
  | TextMessageEndEvent
  | (Omit<CustomEvent, "value"> & { value: V })
  | RunErrorEvent;

/** Host-selected public projection. Never send private journal/provider data blindly.
 * Publications after execution ends are ignored. Custom values must be cloneable. */
export interface AgUiRunPublisher<V> {
  /** Publish a detached protocol extension; cannot forge run lifecycle events. */
  event(event: AgUiPresentationEvent): void;
  /** Cumulative provisional text. A non-prefix replacement opens a new message. */
  text(snapshot: string): void;
  endText(): void;
  custom(name: string, value: V): void;
}
export interface AgUiRunOptions<R, V, Y> {
  readonly threadId: string;
  /** Optional externally assigned attempt identity; generated on execution otherwise. */
  readonly runId?: string;
  /** Public-safe failure text; the original error still propagates to the owner. */
  readonly errorMessage: string;
  execute(publish: AgUiRunPublisher<V>): Operation<R, Y>;
  /** Synchronous public outcome projection after successful execution and joined
   * cleanup. Omit/return undefined for a plain attempt finish. The adapter clones
   * the projection; discovery, answer validation and continuation remain host-owned. */
  outcome?(result: R): RunFinishedEvent["outcome"];
}
/** Single-owner attempt with independently readable AG-UI events. */
export type AgUiRun<R, V, Y> = StreamingRun<R, AgUiRunEvent<V>, Y>;
