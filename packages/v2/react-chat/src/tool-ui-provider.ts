import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ToolPresentationQuestion, ToolPresentationSource } from "@sweatpan.ts/chat-client";
import type {
  ChatSessionProviderProps,
  PluginHandlerError,
  ToolUIPlugin,
  ToolUIProviderProps,
} from "./contracts.ts";
import { PluginRunner } from "./plugin-runner.ts";

/** Internal provider value shared by questions, outlets, results, and transcripts. */
export interface ToolUIContextValue {
  readonly source?: ToolPresentationSource;
  readonly placement?: (question: ToolPresentationQuestion) => string;
  readonly registry: ReadonlyMap<string, ToolUIPlugin>;
  readonly runner: PluginRunner;
}

const ToolUIContext = createContext<ToolUIContextValue | undefined>(undefined);

/** Read the nearest provider, or throw when a tool UI component is rendered outside one. */
export function useToolUI(): ToolUIContextValue {
  const ui = useContext(ToolUIContext);
  if (!ui) {
    throw new Error("Missing ToolUIProvider");
  }
  return ui;
}

/** Read the nearest provider when present (headless renderers work without one). */
export function useOptionalToolUI(): ToolUIContextValue | undefined {
  return useContext(ToolUIContext);
}

/** Look up the plugin for a tool part by durable program (falling back to name only when absent). */
export function pluginForPart(
  registry: ReadonlyMap<string, ToolUIPlugin>,
  part: { readonly program?: string; readonly name: string },
): ToolUIPlugin | undefined {
  return part.program ? registry.get(part.program) : registry.get(part.name);
}

function reportPluginError(failure: PluginHandlerError) {
  console.error(
    `Plugin handler failed for ${failure.program}/${failure.effect} (${failure.questionId}):`,
    failure.error,
  );
}

/** Registration, placement, and generator lifecycle host for tool UI plugins.
 * Mounting/unmounting never answers or cancels a durable tool on the server;
 * unmounting cleans up local client generator scopes only. */
export function ToolUIProvider({
  source,
  plugins,
  placement,
  onPluginError,
  children,
}: ToolUIProviderProps) {
  // Stabilize registry across inline `plugins={[a, b]}` renders as long as the plugin identities match.
  const stablePluginsRef = useRef<readonly ToolUIPlugin[]>(plugins);
  const samePlugins =
    stablePluginsRef.current.length === plugins.length &&
    stablePluginsRef.current.every((plugin, index) => plugin === plugins[index]);
  const stablePlugins = samePlugins
    ? stablePluginsRef.current
    : (stablePluginsRef.current = plugins);

  const registry = useMemo(() => {
    const map = new Map<string, ToolUIPlugin>();
    for (const plugin of stablePlugins) {
      if (map.has(plugin.program)) {
        throw new Error("Duplicate tool UI registration");
      }
      map.set(plugin.program, plugin);
    }
    return map;
  }, [stablePlugins]);

  const onErrorRef = useRef(onPluginError);
  useEffect(() => {
    onErrorRef.current = onPluginError;
  }, [onPluginError]);

  const [runner] = useState(
    () => new PluginRunner((failure) => (onErrorRef.current ?? reportPluginError)(failure)),
  );

  useEffect(() => {
    if (source) {
      const sync = () => {
        runner.reconcile(source.getSnapshot(), registry);
      };
      sync();
      const unsubscribe = source.subscribe(sync);
      return () => {
        unsubscribe();
        runner.stopAll();
      };
    }
    return () => {
      runner.stopAll();
    };
  }, [source, registry, runner]);

  const value = useMemo<ToolUIContextValue>(
    () => ({ source, placement, registry, runner }),
    [source, placement, registry, runner],
  );
  return createElement(ToolUIContext.Provider, { value }, children);
}

/** Provide registered plugins and presentation source directly from a `useChat` session.
 * Eliminates passing `plugins` twice (once to `useChat` and again to `ToolUIProvider`). */
export function ChatSessionProvider({
  session,
  placement,
  onPluginError,
  children,
}: ChatSessionProviderProps) {
  return createElement(
    ToolUIProvider,
    { source: session.presentation, plugins: session.plugins, placement, onPluginError },
    children,
  );
}
