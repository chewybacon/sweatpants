import type { Plugin } from "vite";
import type { SweatpantsViteOptions } from "./contracts.ts";
import { stripToolModule, SweatpantsTransformError } from "./strip-tool-module.ts";

const SCRIPT_RE = /\.[cm]?[jt]sx?(?:\?.*)?$/;

/**
 * Vite plugin that strips server execution bodies, capabilities, sampling
 * declarations, and server-only helpers/imports from single-file `defineTool(...)`
 * modules in browser builds, while leaving SSR and server builds untouched.
 *
 * Also strips published packages under `node_modules` that ship single-file
 * `defineTool(...)` modules; files without `defineTool` bail out before parsing.
 */
export function sweatpants(options?: SweatpantsViteOptions): Plugin {
  return {
    name: "@sweatpan.ts/vite",
    enforce: "pre",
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
