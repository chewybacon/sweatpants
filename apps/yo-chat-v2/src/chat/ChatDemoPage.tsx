import { Fragment, useState, type ComponentProps } from "react";
import * as stylex from "@stylexjs/stylex";
import {
  ToolView,
  useChat,
  type HttpChatEnvironment,
  type ToolUI,
  type ToolUIRenderProps,
} from "@sweatpan.tsx/chat";
import {
  ChatComposer,
  ChatLayout,
  ChatMessage,
  ChatMessageBubble,
  ChatMessageList,
} from "@astryxdesign/core/Chat";
import { Markdown } from "@astryxdesign/core/Markdown";
import { VStack } from "@astryxdesign/core/VStack";
import { HStack } from "@astryxdesign/core/HStack";
import { Text } from "@astryxdesign/core/Text";
import { Heading } from "@astryxdesign/core/Heading";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";

export interface ChatDemoCopy {
  readonly title: string;
  readonly subtitle: string;
  readonly emptyTitle: string;
  readonly emptyDescription: string;
  readonly placeholder?: string;
  readonly suggestions: readonly { readonly label: string; readonly prompt: string }[];
}

export interface ChatPageOverrides {
  readonly fetch?: typeof fetch;
  readonly environment?: Partial<HttpChatEnvironment>;
}

export interface ChatDemoPageProps extends ChatPageOverrides {
  readonly endpoint: string;
  readonly tools: readonly ToolUI[];
  readonly copy: ChatDemoCopy;
}

const styles = stylex.create({
  centered: { marginInline: "auto" },
  aligned: { paddingInline: 0 },
  tool: { paddingInline: 0, paddingBlock: 0 },
});

function ParkedLayout({ children, composer }: ComponentProps<typeof ChatLayout>) {
  return (
    <VStack gap={3}>
      {children}
      {composer}
    </VStack>
  );
}

function ToolCard({ part, nested, copy: toolCopy, children, result }: ToolUIRenderProps) {
  const label =
    toolCopy?.label === false ? undefined : nested ? part.name : (toolCopy?.label ?? part.name);
  return (
    <Card padding={4}>
      <VStack gap={3}>
        {label && <Text type="label">{label}</Text>}
        {part.phase === "starting" && (
          <Text color="secondary">{toolCopy?.working ?? "Working…"}</Text>
        )}
        {children}
        {part.phase === "awaiting-input" && toolCopy?.waiting && (
          <Text type="supporting">{toolCopy.waiting}</Text>
        )}
        {part.phase === "completed" && result && (
          <VStack gap={2}>
            <Text type="supporting" color="secondary">
              {toolCopy?.completed ?? "Complete"}
            </Text>
            {result}
          </VStack>
        )}
      </VStack>
    </Card>
  );
}

/** Keep the existing site frame; compose the Astryx ai-chat transcript/composer inside it. */
export function ChatDemoPage({
  endpoint,
  tools,
  fetch: send,
  environment,
  copy,
}: ChatDemoPageProps) {
  const chat = useChat({ endpoint, tools }, send ? { ...environment, fetch: send } : environment);
  const [draft, setDraft] = useState("");
  const { phase, messages, threads } = chat;
  const waiting = phase.kind === "waiting";
  const canSend = phase.kind === "idle";
  const canSwitch =
    phase.kind !== "loading" && phase.kind !== "sending" && phase.kind !== "running";
  const thinking =
    (phase.kind === "sending" || phase.kind === "running") && messages.at(-1)?.role !== "assistant";
  const Layout = waiting ? ParkedLayout : ChatLayout;
  function submit(prompt: string) {
    setDraft("");
    void chat.send(prompt);
  }
  return (
    <VStack gap={4} width="100%" maxWidth="calc(var(--spacing-10) * 20)" xstyle={styles.centered}>
      <VStack gap={2} paddingInline={4}>
        <HStack justify="between" align="center" wrap="wrap" gap={3}>
          <Heading level={1}>{copy.title}</Heading>
          <Button
            label="New conversation"
            size="sm"
            variant="ghost"
            onClick={() => {
              setDraft("");
              void threads.create();
            }}
            isDisabled={!canSwitch}
          />
        </HStack>
        <Text color="secondary">{copy.subtitle}</Text>
      </VStack>
      {threads.list.length > 1 && (
        <HStack as="nav" aria-label="Conversations" gap={2} wrap="wrap">
          {threads.list.map((thread) => (
            <Button
              key={thread.id}
              label={thread.title}
              variant={thread.id === threads.current ? "primary" : "ghost"}
              isDisabled={!canSwitch}
              onClick={() => {
                setDraft("");
                void threads.select(thread.id);
              }}
            />
          ))}
        </HStack>
      )}
      <Layout
        density="compact"
        scrollButton={null}
        composer={
          <VStack gap={3}>
            {chat.error && <Text role="alert">{chat.error}</Text>}
            {phase.kind === "unconfirmed" && (
              <HStack gap={2}>
                <Button label="Retry same command" onClick={() => void phase.retry()} />
                <Button label="Check status" onClick={() => void phase.check()} />
              </HStack>
            )}
            {phase.kind === "unavailable" && (
              <HStack gap={2}>
                <Button label="Retry connection" onClick={() => void phase.retry()} />
              </HStack>
            )}
            {phase.kind === "paused" && (
              <HStack gap={2}>
                <Button label="Continue" onClick={() => void phase.resume()} />
              </HStack>
            )}
            {!waiting && (
              <ChatComposer
                value={draft}
                onChange={setDraft}
                onSubmit={submit}
                isDisabled={!canSend}
                placeholder={copy.placeholder ?? "Message the assistant…"}
              />
            )}
          </VStack>
        }
      >
        {!messages.length && phase.kind !== "unconfirmed" && phase.kind !== "unavailable" && (
          <VStack gap={4} paddingBlock={8}>
            <Heading level={2}>{copy.emptyTitle}</Heading>
            <Text color="secondary">{copy.emptyDescription}</Text>
            <HStack gap={2} wrap="wrap">
              {copy.suggestions.map((suggestion) => (
                <Button
                  key={suggestion.label}
                  label={suggestion.label}
                  isDisabled={!canSend}
                  onClick={() => submit(suggestion.prompt)}
                />
              ))}
            </HStack>
          </VStack>
        )}
        <ChatMessageList xstyle={styles.aligned}>
          {messages.map((message) => (
            <ChatMessage key={message.id} sender={message.role}>
              <ChatMessageBubble
                variant={message.role === "assistant" ? "ghost" : undefined}
                width={message.role === "assistant" ? "100%" : undefined}
                xstyle={message.role === "assistant" ? styles.tool : undefined}
              >
                {message.role === "user"
                  ? message.parts.map((part, index) => <Fragment key={index}>{part.text}</Fragment>)
                  : message.parts.map((part, index) =>
                      part.type === "tool" ? (
                        <ToolView key={part.id} part={part} tools={tools} renderTool={ToolCard} />
                      ) : (
                        <Markdown key={index}>{part.text}</Markdown>
                      ),
                    )}
              </ChatMessageBubble>
            </ChatMessage>
          ))}
          {thinking && (
            <ChatMessage key="busy-status" sender="assistant">
              <ChatMessageBubble variant="ghost" width="100%" xstyle={styles.tool}>
                <Text color="secondary" role="status">
                  Thinking…
                </Text>
              </ChatMessageBubble>
            </ChatMessage>
          )}
        </ChatMessageList>
      </Layout>
    </VStack>
  );
}
