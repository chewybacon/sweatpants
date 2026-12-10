import type {
  Context,
  Model,
  Message,
  SimpleStreamOptions,
  AssistantMessage,
  ToolChoice,
} from "@earendil-works/pi-ai";
import type { ChatMessagePart, ModelGenerationOptions, ModelRequest } from "@sweatpan.ts/providers";

import { encodeContent } from "./content.ts";

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const REQUIRED_TOOL_CHOICE_APIS = new Set([
  "openai-responses",
  "azure-openai-responses",
  "openai-completions",
  "mistral-conversations",
]);

const ANY_TOOL_CHOICE_APIS = new Set([
  "anthropic-messages",
  "bedrock-converse-stream",
  "google-generative-ai",
  "google-vertex",
]);

const RESPONSE_FORMAT_APIS = new Set([
  "openai-responses",
  "azure-openai-responses",
  "openai-completions",
  "mistral-conversations",
  "anthropic-messages",
  "bedrock-converse-stream",
  "google-generative-ai",
  "google-vertex",
]);

const RESPONSE_FORMAT_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

type JsonSchemaResponseFormat = NonNullable<ModelGenerationOptions["responseFormat"]>;

function mapToolChoice(
  toolChoice: ModelGenerationOptions["toolChoice"],
  api: string,
  hasTools: boolean,
): ToolChoice | undefined {
  if (toolChoice === undefined || toolChoice === "auto" || toolChoice === "none") {
    return toolChoice;
  }
  if (!hasTools) {
    throw new Error('Pi-ai toolChoice "required" requires at least one declared tool');
  }
  if (REQUIRED_TOOL_CHOICE_APIS.has(api)) {
    // pi-ai streamSimple's narrow ToolChoice union omits "required", while all four
    // OpenAI/Mistral APIs forward options.toolChoice verbatim onto their wire request.
    return "required" as unknown as ToolChoice;
  }
  if (ANY_TOOL_CHOICE_APIS.has(api)) {
    // Anthropic, Bedrock Converse, and Google APIs accept "any" for forced tool use.
    return "any" as unknown as ToolChoice;
  }
  throw new Error(`Unsupported pi-ai toolChoice "required" for API: ${api}`);
}

function stripSchemaMeta(schema: Record<string, unknown>): Record<string, unknown> {
  const copy = structuredClone(schema);
  delete copy.$schema;
  return copy;
}

function buildResponseFormatOnPayload(
  api: string,
  responseFormat: JsonSchemaResponseFormat,
): NonNullable<SimpleStreamOptions["onPayload"]> {
  const name = responseFormat.name ?? "response";
  if (!RESPONSE_FORMAT_NAME_RE.test(name)) {
    throw new Error(`Invalid responseFormat name: ${name}`);
  }
  const strict = responseFormat.strict ?? false;
  const schema = stripSchemaMeta(responseFormat.schema);

  if (api === "openai-responses" || api === "azure-openai-responses") {
    return (payload) => {
      if (!payload || typeof payload !== "object") {
        return payload;
      }
      const record = payload as Record<string, unknown>;
      const existingText =
        record.text && typeof record.text === "object"
          ? (record.text as Record<string, unknown>)
          : {};
      return {
        ...record,
        text: {
          ...existingText,
          format: { type: "json_schema", name, schema: structuredClone(schema), strict },
        },
      };
    };
  }

  if (api === "openai-completions") {
    return (payload) => {
      if (!payload || typeof payload !== "object") {
        return payload;
      }
      return {
        ...(payload as Record<string, unknown>),
        response_format: {
          type: "json_schema",
          json_schema: { name, schema: structuredClone(schema), strict },
        },
      };
    };
  }

  if (api === "mistral-conversations") {
    return (payload) => {
      if (!payload || typeof payload !== "object") {
        return payload;
      }
      // Mistral SDK payload uses camelCase `responseFormat` before wire serialization.
      return {
        ...(payload as Record<string, unknown>),
        responseFormat: {
          type: "json_schema",
          jsonSchema: { name, schemaDefinition: structuredClone(schema), strict },
        },
      };
    };
  }

  if (api === "anthropic-messages") {
    return (payload) => {
      if (!payload || typeof payload !== "object") {
        return payload;
      }
      const record = payload as Record<string, unknown>;
      const existing =
        record.output_config && typeof record.output_config === "object"
          ? (record.output_config as Record<string, unknown>)
          : {};
      return {
        ...record,
        output_config: {
          ...existing,
          format: { type: "json_schema", schema: structuredClone(schema) },
        },
      };
    };
  }

  if (api === "bedrock-converse-stream") {
    return (payload) => {
      if (!payload || typeof payload !== "object") {
        return payload;
      }
      const record = payload as Record<string, unknown>;
      const existingOutput =
        record.outputConfig && typeof record.outputConfig === "object"
          ? (record.outputConfig as Record<string, unknown>)
          : {};
      return {
        ...record,
        outputConfig: {
          ...existingOutput,
          textFormat: {
            type: "json_schema",
            structure: {
              jsonSchema: {
                name,
                schema: JSON.stringify(schema),
              },
            },
          },
        },
      };
    };
  }

  // google-generative-ai / google-vertex
  return (payload) => {
    if (!payload || typeof payload !== "object") {
      return payload;
    }
    const record = payload as Record<string, unknown>;
    const existingConfig =
      record.config && typeof record.config === "object"
        ? (record.config as Record<string, unknown>)
        : {};
    return {
      ...record,
      config: {
        ...existingConfig,
        responseMimeType: "application/json",
        responseJsonSchema: structuredClone(schema),
      },
    };
  };
}

function assistant(part: ChatMessagePart): AssistantMessage["content"][number] {
  if (part.type === "text") {
    return { type: "text", text: part.text };
  }
  if (part.type === "reasoning") {
    if (part.format !== null) {
      throw new Error("Unsupported pi-ai reasoning format");
    }
    return {
      type: "thinking",
      thinking: part.text,
      thinkingSignature: part.signature ?? undefined,
      redacted: part.redacted,
    };
  }
  if (part.type === "tool-call") {
    const input = part.toolCall.input;
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("Pi-ai tool arguments must be an object");
    }
    // The input context was detached before translation.
    return {
      type: "toolCall",
      id: part.toolCall.id,
      name: part.toolCall.name,
      arguments: Object.fromEntries(Object.entries(input)),
      thoughtSignature: part.toolCall.thoughtSignature ?? undefined,
    };
  }
  throw new Error(`Unsupported pi-ai assistant modality: ${part.type}`);
}

export function encode(
  request: ModelRequest,
  model: Model<string>,
): { context: Context; options: SimpleStreamOptions } {
  const context = structuredClone(request.context);
  const { responseFormat, topP, topK, thinking, toolChoice, ...options } = structuredClone(
    request.options ?? {},
  );
  if (topP !== undefined || topK !== undefined) {
    throw new Error("Unsupported pi-ai generation option");
  }
  if (responseFormat !== undefined && !RESPONSE_FORMAT_APIS.has(model.api)) {
    throw new Error(`Unsupported pi-ai responseFormat for API: ${model.api}`);
  }
  const mappedToolChoice = mapToolChoice(toolChoice, model.api, context.tools.length > 0);
  const onPayload = responseFormat
    ? buildResponseFormatOnPayload(model.api, responseFormat)
    : undefined;
  if (
    options.maxTokens !== undefined &&
    (!Number.isSafeInteger(options.maxTokens) ||
      options.maxTokens <= 0 ||
      options.maxTokens > model.maxTokens)
  ) {
    throw new Error("Invalid pi-ai output token limit");
  }
  if (
    thinking !== undefined &&
    ((thinking !== "off" && !model.reasoning) || model.thinkingLevelMap?.[thinking] === null)
  ) {
    throw new Error("Unsupported pi-ai reasoning level");
  }
  for (const budget of Object.values(options.thinkingBudgets ?? {})) {
    if (!Number.isSafeInteger(budget) || budget < 0) {
      throw new Error("Invalid pi-ai thinking budget");
    }
  }
  const messages: Message[] = [];
  const instructions: string[] = [];
  const pending = new Map<string, string>();
  const seen = new Set<string>();
  for (const message of context.messages) {
    if (message.role === "system" || message.role === "developer") {
      if (messages.length) {
        throw new Error("Pi-ai instructions must precede conversation messages");
      }
      instructions.push(message.content);
    } else if (message.role === "tool") {
      if (pending.get(message.toolCallId) !== message.name) {
        throw new Error("Unmatched pi-ai tool result");
      }
      pending.delete(message.toolCallId);
      messages.push({
        role: "toolResult",
        toolCallId: message.toolCallId,
        toolName: message.name,
        content: encodeContent(message.content, model.input),
        isError: message.isError,
        timestamp: 0,
      });
    } else {
      if (pending.size) {
        throw new Error("Unsettled pi-ai tool calls");
      }
      if (message.role === "user") {
        messages.push({
          role: "user",
          content: encodeContent(message.content, model.input),
          timestamp: 0,
        });
      } else {
        const content = message.content.map(assistant);
        for (const part of content) {
          if (part.type === "toolCall") {
            if (seen.has(part.id)) {
              throw new Error("Duplicate pi-ai tool call identity");
            }
            seen.add(part.id);
            pending.set(part.id, part.name);
          }
        }
        messages.push({
          role: "assistant",
          content,
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: structuredClone(usage),
          stopReason: pending.size ? "toolUse" : "stop",
          timestamp: 0,
        });
      }
    }
  }
  if (pending.size) {
    throw new Error("Unsettled pi-ai tool calls");
  }
  const encodedOptions: SimpleStreamOptions = {
    ...options,
    toolChoice: mappedToolChoice,
    reasoning: thinking === "off" ? undefined : thinking,
  };
  if (onPayload) {
    encodedOptions.onPayload = onPayload;
  }
  return {
    context: {
      messages,
      systemPrompt: instructions.length ? instructions.join("\n\n") : undefined,
      tools: context.tools.map((tool) => ({
        name: tool.name,
        description: tool.description ?? "",
        parameters: structuredClone(tool.parameters),
      })),
    },
    options: encodedOptions,
  };
}
