import type { SourceMap } from "magic-string";

/** Configuration for the `@sweatpan.ts/vite` plugin. */
export interface SweatpantsViteOptions {
  /** Additional module specifiers treated as sources of `defineTool` (defaults to
   * `@sweatpan.ts/tools` and `@sweatpan.ts/agent`). */
  readonly toolModules?: readonly string[];
  /** Published package names containing single-file `defineTool(...)` modules.
   * Excluded from Vite dev `optimizeDeps` pre-bundling so client stripping runs in
   * both `vite dev` and `vite build`. */
  readonly packages?: readonly string[];
}

/** Result returned by `stripToolModule` when a module contains stripped `defineTool` chains. */
export interface StripToolModuleResult {
  readonly code: string;
  readonly map: SourceMap;
}
