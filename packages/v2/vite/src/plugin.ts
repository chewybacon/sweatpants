import type { Plugin } from "vite";
import type { SweatpantsViteOptions } from "./contracts.ts";
import {
  DEFAULT_TOOL_MODULES,
  isForbiddenClientSpecifier,
  stripToolModule,
  SweatpantsTransformError,
} from "./strip-tool-module.ts";

const SCRIPT_RE = /\.[cm]?[jt]sx?(?:\?.*)?$/;

/**
 * Vite plugin that strips server execution bodies, capabilities, sampling
 * declarations, and server-only helpers/imports from single-file `defineTool(...)`
 * modules in browser builds, while leaving SSR and server builds untouched.
 *
 * Also enforces a client-environment `resolveId` guard so transitive server-only
 * imports (`node:*`, `@sweatpan.ts/agent`, `@sweatpan.ts/tools` root, SQLite,
 * workers, providers, hosting/durable/execution) fail the client build loudly.
 */
export function sweatpants(options?: SweatpantsViteOptions): Plugin {
  const toolModules = new Set(DEFAULT_TOOL_MODULES);
  for (const mod of options?.toolModules ?? []) {
    toolModules.add(mod);
  }
  const excludedPackages = options?.packages ? [...options.packages] : [];

  return {
    name: "@sweatpan.ts/vite",
    enforce: "pre",
    config() {
      if (excludedPackages.length === 0) {
        return null;
      }
      return {
        environments: {
          client: {
            optimizeDeps: {
              exclude: excludedPackages,
            },
          },
        },
      };
    },
    resolveId(source, importer) {
      if (this.environment.config.consumer !== "client") {
        return null;
      }
      if (!importer || importer.startsWith("\0")) {
        return null;
      }
      if (isForbiddenClientSpecifier(source, toolModules)) {
        this.error(
          `Server-only module "${source}" cannot be imported into the client bundle (imported by ${importer}). Move server code to a server-only module or use browser-safe subpaths (e.g. "@sweatpan.ts/tools/contract", "@sweatpan.ts/core").`,
        );
      }
      return null;
    },
    transform(code, id) {
      if (this.environment.config.consumer !== "client") {
        return null;
      }
      if (id.startsWith("\0") || !SCRIPT_RE.test(id) || !code.includes("defineTool")) {
        return null;
      }
      try {
        return stripToolModule(code, id, options);
      } catch (error) {
        if (error instanceof SweatpantsTransformError) {
          this.error(error.message);
        }
        throw error;
      }
    },
  };
}
