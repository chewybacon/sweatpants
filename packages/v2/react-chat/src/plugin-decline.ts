import type { PluginDecline } from "./contracts.ts";
import { PLUGIN_DECLINE_BRAND } from "./types.ts";

/** Return an explicit domain decline from a `definePlugin(tool).onElicit` generator handler.
 * The question's source must support `decline`; otherwise the failure is reported through
 * `onPluginError` and the question shows an alert. */
export function decline<E>(error: E): PluginDecline<E> {
  return Object.freeze({ [PLUGIN_DECLINE_BRAND]: true as const, ok: false as const, error });
}

/** Internal brand check distinguishing `decline(error)` from ordinary response values. */
export function isPluginDecline(value: unknown): value is PluginDecline<unknown> {
  return typeof value === "object" && value !== null && PLUGIN_DECLINE_BRAND in value;
}
