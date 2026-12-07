# Footguns & Non-Goals

What the framework intentionally does **not** handle automatically — these belong to the application author.

## Explicit non-goals (author responsibility)

- **Conflicting commands / races:** We reject stale or conflicting operations rather than guessing intent or auto-retrying. Serialize commands or handle rejection and reread authoritative state.
- **Atomic batches:** Batching answers is not a cross-journal transaction. Handle partial acceptance and lost acks per answer.
- **Send as implicit answer or interrupt:** Sending a message never answers a pending question or cancels a turn by default. Define predecessor and concurrency policy explicitly.
- **Cancellation as rollback:** Logical cancellation does not roll back external state or run arbitrary durable `finally` blocks. Declare required repair or compensation explicitly.
- **Auto-recovering uncertain IO:** We do not retry occupied or uncertain external effects on timeout or new input. Supply idempotency, fencing, or reconciliation.
- **Readers owning execution:** Observation does not advance work, own lifetimes, or prove a live owner. Choose request-owned vs app-owned execution and rebuild state on reconnect.
- **Host/attempt coupling:** Attempt cancellation does not own a host or form a global lease. Wire scope lifetimes, signal routing, and cleanup advancement explicitly.
- **Trusted in-process callers:** In-process JS/TS callers share the host trust boundary. We protect wire boundaries, durable grants, storage atomicity, and internal library invariants — not callers mutating their own in-flight argument objects or forging same-process references.

## Runtime boundaries to respect

- **Sync SQLite transactions vs `yield*`:** Sync tx runners reject yielded ops (even scope lookup). Acquire decorated connections before entering a transaction; keep SQL middleware sync.
- **Read-only SQLite handles:** Constructing a journal store still runs schema setup and write locks. Use the SQLite history inspection API for read-only DBs.
- **VM library globals:** Arbitrary runtime exports are not checkpoint-safe. Expose tested subsets under pinned program IDs and test restore and cleanup.
- **Inspection vs checkpoints:** Diagnostic captures are read-only observations, never recovery checkpoints or answer authority.
- **Terminal events before cleanup:** Emit `finished` only after nested cleanup joins. Keep public errors separate from private exceptions; resume by delivered-stream offset.
- **`runtime.start` scope isolation:** `runtime.start` starts a fresh host root and does not inherit parent middleware; a returned handle is not an admission receipt. Bind dependencies inside the producer root.
- **Child resume without parent body:** Reopen resumes stored children before reacquiring the parent body. Validate admission from declarations, not body acquisition; a route is not a grant.
- **Per-tool hosts:** Child tools have their own hosts and do not inherit root host middleware. Use `installHostingMiddleware` inside each producer root (and reinstall across `runtime.start`).
