# yo-chat Worker CPU profiling

From the repository root:

```sh
pnpm --filter yo-chat dev:profile      # three repetitions
pnpm --filter yo-chat dev:profile 5    # five repetitions
```

To compare exact saved builds, set `YO_CHAT_CPU_PROFILE_BUNDLE` to a captured
`run-N/worker.js` path and run one repetition at a time, alternating before and
after (reverse their order in successive pairs). The fixture uses that bundle
with fresh storage and the same assertions. Metadata records its path and SHA;
the working-tree revision then describes the harness, not the frozen worker.
This override exists only in the profiling test fixture, never in product apps.

Profiles under `.artifacts/profiles/<timestamp>/` measure the local workerd
isolate. The samples exclude startup, D1 and the Node test runner. Use
production telemetry to verify billed CPU time.
