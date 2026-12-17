# TypeScript monorepo policy

## Libraries built with tsc

- Set `composite: true`, `emitDeclarationOnly: true` and an explicit `outDir`.
- Reference workspace dependencies in the package tsconfig. Add the package
  to the root tsconfig references and keep the root `files` array empty.
- Put `development` first on every exported subpath and point it at the
  TypeScript source. Point production exports at built artifacts.
- Verify with `pnpm exec tsc -b`.

## Bundler applications

Use `noEmit: true` without composite builds. Declare dependencies in the
manifest and provide a `check` script running `tsc --noEmit`. Keep apps and
non-TypeScript workspaces out of the root build references.

Reserve path mappings for local aliases, temporary migrations or external
dependencies without development exports.

## Troubleshooting

### Common Errors

| Error                                                                                     | Cause                                    | Solution                                                           |
| ----------------------------------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------ |
| `Referenced project must have setting 'composite': true`                                  | Missing composite flag                   | Add `"composite": true` to referenced workspace's tsconfig         |
| `Cannot find module '@sweatpants/...'`                                                    | Missing dependency or development export | Check package.json has workspace dependency AND development export |
| Go to Definition opens `.d.ts` file                                                       | Missing declarationMap                   | Verify base config has `"declarationMap": true` (already set)      |
| `error TS5096: Option 'allowImportingTsExtensions' can only be used when 'noEmit' is set` | Composite conflicts with base config     | Add `"emitDeclarationOnly": true` to workspace tsconfig            |
| `error TS6305: Output file has not been built`                                            | outDir not set                           | Add explicit `"outDir": "./dist"`                                  |
