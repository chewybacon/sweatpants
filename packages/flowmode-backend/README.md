# @sweatpants/flowmode-backend

Workflow kernel integration with the shared program attachment and journal authority.

`createKernelProgram({ bundle, runtime, bindOperation })` assembles a verified
`KernelProgramBundle` and a `WorkflowRuntime` through the existing
`createWorkflowProgramDriver`. Its `createDriver()` shares manifest lookup,
artifact verification and backend construction across language adapters. It does
not introduce another execution loop or own the journal. Kernel acquisition stays
on the runtime; `prepareWorkflow` supplies scoped acquisition and disposal.

The [backend](src/index.ts) maps kernel exchanges to durable operations.
The host owns admission, routing and authorization. Preserve the pending
request across transport failure and resume only with an accepted outcome.
