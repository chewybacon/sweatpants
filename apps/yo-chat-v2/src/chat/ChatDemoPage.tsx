import type { ComponentProps, ReactNode } from "react";
import * as stylex from "@stylexjs/stylex";
import { useState } from "react";
import { ToolUIProvider, ToolOutlet, useChat } from "@sweatpan.tsx/chat";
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
import type { ToolUIPlugin } from "@sweatpan.tsx/chat";
import {
  defaultHttpChatEnvironment,
  type HttpChatClientConfig,
  type HttpChatEnvironment,
} from "@sweatpan.ts/chat-client";

export interface ChatDemoPageProps {
  fetch?: typeof fetch;
  config: HttpChatClientConfig;
  environment?: HttpChatEnvironment;
  renderResult(value: unknown): ReactNode;
  plugins: readonly ToolUIPlugin[];
  title: string;
  subtitle: string;
  emptyTitle: string;
  emptyDescription: string;
  placeholder: string;
  waitingLabel?: string;
  toolLabel?: string;
  showToolLabel?: boolean;
  workingLabel?: string;
  completedLabel?: string;
  suggestions: readonly { label: string; prompt: string }[];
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
  fetch: send,
  config,
  environment,
  plugins,
  renderResult,
  ...copy
}: ChatDemoPageProps) {
  const [sessionEnvironment] = useState(() => {
    if (environment) {
      return environment;
    }
    const defaults = defaultHttpChatEnvironment();
    return { fetch: send ?? defaults.fetch, storage: defaults.storage };
  });
  const state = useChat(config, sessionEnvironment);
  const [draft, setDraft] = useState("");
  const { waiting, running, messages } = state;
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
              void state.select();
            }}
            isDisabled={state.busy || !state.loaded}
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
                void state.select(thread.thread);
              }}
            />
          ))}
        </HStack>
      )}
      <ToolUIProvider source={state.presentation} plugins={plugins}>
        <Layout
          density="compact"
          scrollButton={null}
          composer={
            <VStack gap={3}>
              {state.error && <Text role="alert">{state.error}</Text>}
              <HStack gap={2}>
                {state.pending && (
                  <Button
                    label="Retry same command"
                    isDisabled={state.busy}
                    onClick={() => void state.retry()}
                  />
                )}
                {running && !waiting && !state.pending && (
                  <Button
                    label="Continue conversation"
                    isDisabled={state.busy}
                    onClick={() => void state.resume()}
                  />
                )}
                {state.error && (
                  <Button
                    label="Check status"
                    isDisabled={state.busy}
                    onClick={() => void state.refresh()}
                  />
                )}
              </HStack>
              {!waiting && (
                <ChatComposer
                  value={draft}
                  onChange={setDraft}
                  onSubmit={submit}
                  isDisabled={!state.canSend}
                  placeholder={copy.placeholder}
                />
              )}
            </VStack>
          }
        >
          {!messages.length && !state.pending && (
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
            {messages.map((message) =>
              message.type === "prompt" ? (
                <ChatMessage key={message.id} sender="user">
                  <ChatMessageBubble>{message.text}</ChatMessageBubble>
                </ChatMessage>
              ) : (
                <ChatMessage key={message.id} sender="assistant">
                  <ChatMessageBubble variant="ghost" width="100%" xstyle={styles.tool}>
                    {message.type === "tool" ? (
                      <Card padding={4}>
                        <VStack gap={3}>
                          {copy.showToolLabel !== false && (
                            <Text type="label">{copy.toolLabel}</Text>
                          )}
                          {!message.questions.length && (
                            <Text color="secondary">{copy.workingLabel}</Text>
                          )}
                          {message.questions.map((question) => (
                            <ToolOutlet key={question.id} question={question.id} />
                          ))}
                          {message.questions.some((question) => question.state === "open") && (
                            <Text type="supporting">{copy.waitingLabel}</Text>
                          )}
                          {message.status === "completed" && (
                            <VStack gap={2}>
                              <Text type="supporting" color="secondary">
                                {copy.completedLabel}
                              </Text>
                              {renderResult(message.result)}
                            </VStack>
                          )}
                        </VStack>
                      </Card>
                    ) : message.text ? (
                      <Markdown>{message.text}</Markdown>
                    ) : (
                      <Text color="secondary" role="status">
                        Thinking…
                      </Text>
                    )}
                  </ChatMessageBubble>
                </ChatMessage>
              ),
            )}
          </ChatMessageList>
        </Layout>
      </ToolUIProvider>
    </VStack>
  );
}
