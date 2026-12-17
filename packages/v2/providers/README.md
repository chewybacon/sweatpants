# Model providers

`ModelProvider<Y>` describes one scoped inference stream using the canonical
`ModelRequest`, `ModelStreamEvent` and `ModelResponse` vocabulary ported from v1.
Install it using the runtime's ordinary `composition.createApi`; middleware wraps
`stream(request)` at subscription time and may wrap the returned subscription to
observe events. Request selection can use ordinary scoped contexts.

A subscription starts one request and owns its physical lifetime. Partial events
are provisional. The terminal response is complete provider output, which hosting
may subsequently validate and accept into a journal. Exceptions and cancellation
must not fabricate a successful terminal response. Repeating a subscription starts
another request; this is not a broadcast source or a durable response log.

The portable request contains context (messages and tool declarations) plus generation
options. Provider selection, credentials, endpoint configuration and abort wiring
belong to the host/adapter assembly. A production host must pin model selection as
part of its durable invocation identity. Check each adapter for supported
modalities and request limits.

When the host owns inference, disconnecting a reader leaves the model request
running. With a retained buffer, a reader can resume from its frame offset.
Journal replay recovers accepted responses only. It cannot replay live deltas.

Model limits and accounting remain separate from execution. `ModelInfo` is safe data
for display and planning. `measureContextBudget(info, { tokens, kind }, reservedOutput)`
computes remaining context from a count of the exact next request, including tools
and media. `kind` preserves measured versus estimated counts. Unknown limits produce
unknown fit; exceeding a known limit produces false. Output reservations also respect
the model output cap. No tokenizer, automatic truncation, summarization, cumulative
billing store or enforcement middleware is installed by this helper. A previous
response's total usage is not a count of the next prompt.

Usage preserves reasoning and cache-write breakdowns without double counting, and
unreported values remain unknown. Costs are reported adapter/SDK costs rather than
an invoice guarantee. A host can aggregate accepted responses for conversation usage;
billing for failed/unaccepted attempts requires separate operational telemetry.

`ImageProvider.generate` is a separate scoped operation using text/image input and
complete image output, preserving the same physical cancellation and host-owned
journal boundary. Voice APIs are deferred; audio remains a canonical content type
that individual adapters may reject explicitly.

## Scoped capabilities

`createModelProvider`, `createImageProvider`, and `createContextCounter` bind
ordinary `Api` facades. Supply drivers, call `.operations`, observe with `.around`,
and replace a driver within a scope with `.install`. Captured facades resolve at
call time; an open subscription retains its source and acquisition lifetime.
Stream middleware intercepts acquisition; wrap the returned `next` to observe
frames. Never return a subscription from an already-exited scope or retry inference
by calling `next` twice.

Context counting requires a driver for the exact prepared request, including tools
and media. Preserve `measured` versus `estimated` provenance. No tokenizer or
universal token estimate is provided. Budget arithmetic remains pure.
