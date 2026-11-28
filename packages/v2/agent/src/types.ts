import type { z } from "zod";
import type { EffectDefinition } from "@sweatpan.ts/core";
import type { ToolDefinition } from "@sweatpan.ts/tools";

type Effects = Record<string, EffectDefinition>;

/** Erased local tool representation used internally by defineAgent and serveChatWorker. */
export type BoundTool = ToolDefinition<z.ZodType, Effects, Effects, unknown>;
