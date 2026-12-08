import type { SourceMap } from "magic-string";

/** Configuration for the `@sweatpan.ts/vite` plugin. */
export interface SweatpantsViteOptions {
  /** Additional module specifiers treated as sources of `defineTool` (defaults to
   * `@sweatpan.ts/tools` and `@sweatpan.ts/agent`). */
  readonly toolModules?: readonly string[];
}

/** Result returned by `stripToolModule` when a module contains stripped `defineTool` chains. */
export interface StripToolModuleResult {
  readonly code: string;
  readonly map: SourceMap;
}
