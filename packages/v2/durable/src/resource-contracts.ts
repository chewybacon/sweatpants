import type { Operation, Outcome } from "@standard-durability/core";
import type { PendingRequest, ResolutionGrant } from "./contracts.ts";
import type { ScopeBoundary } from "@sweatpan.ts/execution";

/** Logical reference. Not a grant. Unique even if a tree is later replaced. */
export interface ResourceRef {
  readonly allocation: string;
  readonly id: string;
}

export type ResourceCommand =
  | { readonly kind: "allocate"; readonly binding: string }
  | {
      readonly kind: "send" | "receive" | "release";
      readonly ref: ResourceRef;
      readonly binding: string;
    };

export interface ResourceRequest {
  readonly effect: string;
  readonly input: unknown;
  readonly resource: ResourceCommand;
}

/** Stable locator. The receiving port, not the address, grants permission. */
export interface ReturnTarget {
  readonly effect: string;
  readonly binding: string;
  readonly ref: ResourceRef;
}

export interface Publication {
  readonly replyTo: ReturnTarget;
  readonly grant: ResolutionGrant;
  readonly request: { readonly effect: string; readonly input: unknown };
  readonly context: unknown;
  readonly binding: string;
  readonly scope: ScopeBoundary;
  readonly blocking: boolean;
}

export interface ReplyAcceptance {
  readonly occurrence: ResolutionGrant;
  readonly receipt: string;
  readonly duplicate: boolean;
}
export type Reply = Outcome<unknown, unknown>;

/** Detached, trusted history projection for one committed send. */
export interface Submission {
  readonly item: Publication;
  readonly winner?: { raw: Reply; outcome: Reply; receipt: string };
  readonly closed: boolean;
}

export interface ResourceSlot {
  readonly ref: ResourceRef;
  readonly owner: ScopeBoundary;
  readonly effect: string;
  readonly binding: string;
  readonly allocation: PendingRequest<unknown>;
  publication?: Publication;
  submission?: string;
  dependency?: PendingRequest<unknown>;
  winner?: { raw: Reply; outcome: Reply; receipt: string };
  invalidated?: string;
  release?: string;
}

/** Trusted ingress checks access before lookup and again inside the winning transaction. */
export type ReplyTarget = { readonly grant: ResolutionGrant } | { readonly address: ReturnTarget };
export type ReplyCandidate = ReplyTarget & {
  readonly raw: Reply;
  authorize(): void;
};

export interface ReplyPort<Y> {
  request(grant: ResolutionGrant): Operation<Publication["request"], Y>;
  inspect(candidate: ReplyCandidate): Operation<Publication | ReplyAcceptance, Y>;
  resolve(
    candidate: ReplyCandidate,
    expected: Publication,
    outcome: Reply,
  ): Operation<ReplyAcceptance, Y>;
}

export interface ResourceJournal<Y> extends ReplyPort<Y> {
  apply(
    pending: PendingRequest<ResourceRequest>,
    context: unknown,
    authorize: () => void,
  ): Operation<
    | "accepted"
    | {
        state: "waiting";
        grant: ResolutionGrant;
        pending: PendingRequest<{ effect: string; input: unknown }>;
      },
    Y
  >;
}
