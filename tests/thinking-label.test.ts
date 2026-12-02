import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { AssistantMessageComponent, initTheme } from "@earendil-works/pi-coding-agent";
import { disposeAll, resetDisposed } from "../src/disposable.ts";
import { registerThinkingLabeling } from "../src/thinking-label.ts";

type CapturedHandler = (event: unknown, ctx?: unknown) => Promise<void> | void;

function captureThinkingHandlers(): Map<string, CapturedHandler> {
  const handlers = new Map<string, CapturedHandler>();
  registerThinkingLabeling({
    on(eventName: string, handler: CapturedHandler): void {
      handlers.set(eventName, handler);
    },
  } as never);
  return handlers;
}

test("thinking label formatting prefixes supported provider thinking blocks for display", async () => {
  const handlers = captureThinkingHandlers();
  const event = {
    message: {
      role: "assistant",
      api: "anthropic-messages",
      content: [{ type: "thinking", thinking: "checking options" }],
    },
  };

  await handlers.get("message_update")?.(event, {
    ui: { theme: { fg: (color: string, text: string) => `[${color}]${text}` } },
  });

  assert.deepEqual(event.message.content, [
    { type: "thinking", thinking: "[accent]Thinking: [thinkingText]checking options" },
  ]);
});

test("thinking label formatting leaves unsupported explicit OpenAI APIs unchanged", async () => {
  const handlers = captureThinkingHandlers();
  const thinkingBlock = { type: "thinking", thinking: "raw reasoning" };
  const event = {
    message: {
      role: "assistant",
      api: "openai-chat",
      content: [thinkingBlock],
    },
  };

  await handlers.get("message_end")?.(event, {});

  assert.equal(event.message.content[0], thinkingBlock);
});

test("thinking context sanitization removes presentation labels before model context", async () => {
  const handlers = captureThinkingHandlers();
  const event = {
    messages: [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "\u001b[31mThinking: \u001b[0mThinking: final answer path" },
        ],
      },
      { role: "user", content: "keep me" },
    ],
  };

  await handlers.get("context")?.(event, {});

  assert.deepEqual(event.messages[0]?.content, [
    { type: "thinking", thinking: "final answer path" },
  ]);
  assert.deepEqual(event.messages[1], { role: "user", content: "keep me" });
});

test("Pi 1.7 removes the hidden thinking placeholder as soon as thinking ends", async () => {
  initTheme("dark");
  resetDisposed();
  const handlers = new Map<string, CapturedHandler>();
  registerThinkingLabeling({
    on(eventName: string, handler: CapturedHandler) { handlers.set(eventName, handler); },
    registerMarkdownTransformer() {},
  } as never);

  try {
    const row = new AssistantMessageComponent(undefined, true);
    const message = {
      role: "assistant",
      stopReason: "pending",
      content: [{ type: "thinking", thinking: "checking options" }],
    } as const;
    row.updateContent(message as never, true);
    const visible = () => stripVTControlCharacters(row.render(80).join("\n"));
    assert.match(visible(), /Thinking\.\.\./);

    const finished = { ...message };
    await handlers.get("message_update")?.({ message: finished, assistantMessageEvent: { type: "thinking_end" } });
    row.updateContent(finished as never, true);
    assert.deepEqual(row.render(80), []);

    const reply = {
      ...finished,
      stopReason: "stop",
      content: [...finished.content, { type: "text", text: "Done." }],
    };
    row.updateContent(reply as never, false);
    assert.match(visible(), /Done\./);
    assert.doesNotMatch(visible(), /Thinking\.\.\./);
    row.setHideThinkingBlock(false);
    assert.match(visible(), /checking options/);
  } finally {
    disposeAll();
    resetDisposed();
  }
});
