import type { ComponentProps } from "react";
import * as stylex from "@stylexjs/stylex";
import { useState } from "react";
import {
  ChatSessionProvider,
  ChatTranscript,
  useChat,
  type HttpChatEnvironment,
  type ToolUIPlugin,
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
  readonly plugins: readonly ToolUIPlugin[];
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

/** Keep the existing site frame; compose the Astryx ai-chat transcript/composer inside it. */
export function ChatDemoPage({
  endpoint,
  plugins,
  fetch: send,
  environment,
  copy,
}: ChatDemoPageProps) {
  const state = useChat(
    { endpoint, plugins },
    send ? { ...environment, fetch: send } : environment,
  );
  const [draft, setDraft] = useState("");
  const { phase, messages } = state;
  const waiting = phase.kind === "awaiting-input";
  const Layout = waiting ? ParkedLayout : ChatLayout;
  function submit(prompt: string) {
    setDraft("");
    void state.submit(prompt);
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
              void state.newThread();
            }}
            isDisabled={state.busy || phase.kind === "loading"}
          />
        </HStack>
        <Text color="secondary">{copy.subtitle}</Text>
      </VStack>
      {state.threads.length > 1 && (
        <HStack as="nav" aria-label="Conversations" gap={2} wrap="wrap">
          {state.threads.map((thread) => (
            <Button
              key={thread.thread}
              label={thread.title}
              variant={thread.thread === state.current ? "primary" : "ghost"}
              isDisabled={state.busy}
              onClick={() => {
                setDraft("");
                void state.switchThread(thread.thread);
              }}
            />
          ))}
        </HStack>
      )}
      <ChatSessionProvider session={state}>
        <Layout
          density="compact"
          scrollButton={null}
          composer={
            <VStack gap={3}>
              {state.error && <Text role="alert">{state.error}</Text>}
              {state.recovery.length > 0 && (
                <HStack gap={2}>
                  {state.recovery.map((action) => (
                    <Button
                      key={action.kind}
                      label={action.label}
                      isDisabled={action.disabled}
                      onClick={() => void action.run()}
                    />
                  ))}
                </HStack>
              )}
              {!waiting && (
                <ChatComposer
                  value={draft}
                  onChange={setDraft}
                  onSubmit={submit}
                  isDisabled={!state.canSend}
                  placeholder={copy.placeholder ?? "Message the assistant…"}
                />
              )}
            </VStack>
          }
        >
          {!messages.length && phase.kind !== "uncertain" && (
            <VStack gap={4} paddingBlock={8}>
              <Heading level={2}>{copy.emptyTitle}</Heading>
              <Text color="secondary">{copy.emptyDescription}</Text>
              <HStack gap={2} wrap="wrap">
                {copy.suggestions.map((suggestion) => (
                  <Button
                    key={suggestion.label}
                    label={suggestion.label}
                    isDisabled={!state.canSend}
                    onClick={() => submit(suggestion.prompt)}
                  />
                ))}
              </HStack>
            </VStack>
          )}
          <ChatMessageList xstyle={styles.aligned}>
            <ChatTranscript
              messages={messages}
              renderMessage={({ message, children }) => (
                <ChatMessage sender={message.role}>
                  <ChatMessageBubble
                    variant={message.role === "assistant" ? "ghost" : undefined}
                    width={message.role === "assistant" ? "100%" : undefined}
                    xstyle={message.role === "assistant" ? styles.tool : undefined}
                  >
                    {children}
                  </ChatMessageBubble>
                </ChatMessage>
              )}
              renderText={({ text, role }) =>
                role === "user" ? text : <Markdown>{text}</Markdown>
              }
              renderTool={({ part, nested, copy: toolCopy, children, result }) => {
                const label =
                  toolCopy?.label === false
                    ? undefined
                    : nested
                      ? part.name
                      : (toolCopy?.label ?? part.name);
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
              }}
            />
            {state.thinking && (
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
      </ChatSessionProvider>
    </VStack>
  );
}
