# Legacy worker and history design questions

- Can worker registration load only the tool identity, schemas and capabilities
  on the host? Keep a single authored definition and verify that execution
  actually runs in the worker.
- If a context budget requires compaction, which chat policy owns it? Preserve
  completed tool calls with their results. Test follow-up turns that depend on
  earlier arguments. Provider wire repair alone cannot decide what to retain.
