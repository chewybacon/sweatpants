# yo-chat Playwright suites

## Optional deterministic browser smoke

```bash
pnpm -C apps/yo-chat test:e2e
```

## Extensive live-provider suite

Authenticate once, then run the full suite against the selected provider:

```bash
pnpm --filter @sweatpants/model-provider-pi-ai dev:auth:login --provider openai-codex
pnpm --filter yo-chat test:e2e:provider

# One-off provider/model override without changing the saved selection
pnpm --filter yo-chat test:e2e:provider -- --provider opencode --model gpt-5.5
```

For interactive debugging:

```bash
pnpm --filter yo-chat test:e2e:manual:ui
```
