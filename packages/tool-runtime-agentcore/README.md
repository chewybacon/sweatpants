# @sweatpants/tool-runtime-agentcore

Run local tests with `pnpm --filter @sweatpants/tool-runtime-agentcore test`
and type-check with `pnpm --filter @sweatpants/tool-runtime-agentcore check`.

## Live AWS tests

The [lifecycle suite](e2e/live-agentcore-lifecycle.test.ts) requires AWS credentials
and incurs runtime charges. Use a deployed `sweatpants.agentcore.tool-session.v1`
tracer with `simple_result`, `elicit_then_result`, `sample_then_result` and
`runtime_diagnostics`. Cleanup is best effort.

```sh
AWS_REGION=us-east-1 \
AGENTCORE_RUNTIME_ARN='arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/sweatpants_tool_session_tracer-e09bB9Edx5' \
AGENTCORE_ENDPOINT_NAME=DEFAULT \
AGENTCORE_LIVE_E2E=yes \
AGENTCORE_INVOKER_LOG_LEVEL=warn \
pnpm --filter @sweatpants/tool-runtime-agentcore test:e2e:agentcore
```

## AgentCore tool sampling modes

AgentCore-hosted tools default to host-mediated sampling:

```sh
AGENTCORE_TOOL_SAMPLE_MODE=host
```

In host mode, a tool `ctx.sample()` emits `sample_request` and the Sweatpants host responds with `respond_to_sample` using the selected chat model.

Internal runtime sampling is opt-in:

```sh
AGENTCORE_TOOL_SAMPLE_MODE=internal
AGENTCORE_TOOL_SAMPLE_MODEL_PROVIDER=amazon-bedrock
AGENTCORE_TOOL_SAMPLE_MODEL_ID=zai.glm-5
```

When `AGENTCORE_TOOL_SAMPLE_MODE=internal` and no explicit sample model is set, the runtime inherits `start_tool_session.context.model`. Inheriting app-local models such as `ollama/gemma4:12b-mlx` or `github-copilot/claude-sonnet-4.5` fails clearly; use host mode or configure an explicit AgentCore-reachable sample model such as `amazon-bedrock/zai.glm-5`.

## Runtime-session lifecycle contract

Call `runtimeClient.stopRuntimeSession(handle)` for `completed`, `failed`,
`cancelled` and `orphaned` sessions. Keep `awaiting_elicit` and `awaiting_sample`
sessions open for resumption. The handle records `stopRequestedAt` and `stoppedAt`
when available. Cleanup failure leaves the terminal result visible.
