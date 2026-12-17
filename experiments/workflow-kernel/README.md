# Workflow kernel experiments

From the repository root, use the workspace Node version and built packages.

- [Compiled artifacts](artifact-build/README.md) exercise restart without recompilation.
- [Scheme](scheme-compiler/README.md) and [Lua](lua-compiler/README.md) cover legacy compiler targets.
- [ScriptC](scriptc-scheme/README.md) covers recorded and live compilation.
- [Sampling](sampling/README.md) compares replay with checkpoint restoration.
- [Scoped handoffs](scoped-handoffs/README.md) includes the deferred deadline requirements.

Run `pnpm test:execution-recovery` with the Hoot composition artifact built.
It runs the middleware, executor and host scenarios in sequence. Recovery policy
selects a supported checkpoint or replay. The authority owns accepted history.
A facade resolves in its caller's scope, so the worker must execute commands
inside the scope that owns its installed bindings.
