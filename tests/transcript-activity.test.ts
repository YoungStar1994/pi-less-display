import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
  AssistantMessageComponent,
  CompactionSummaryMessageComponent,
  InteractiveMode,
  SessionManager,
  ToolExecutionComponent,
  getMarkdownTheme,
  initTheme,
  type ExtensionAPI,
  type ToolRendererResolver,
} from "@earendil-works/pi-coding-agent";
import { Container, styleText, visibleWidth } from "@earendil-works/pi-tui";
import { disposeAll, resetDisposed } from "../src/disposable.ts";
import { registerToolDisplayOverrides } from "../src/tool-overrides.ts";
import { registerTranscriptActivity } from "../src/transcript-activity.ts";
import { DEFAULT_TOOL_DISPLAY_CONFIG } from "../src/types.ts";

test("Pi transcript activity displays elapsed time only on the outer turn", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: new Date("2026-12-01T12:00:10Z") });
  initTheme("dark");
  resetDisposed();
  let resolver: ToolRendererResolver;
  let reportTheme: () => void;
  const api = {
    on(event: string, handler: (event: unknown, ctx: unknown) => void) {
      if (event === "session_start") {
        reportTheme = () => handler({}, { ui: { theme: { style: (text, style) => styleText(text, style, "truecolor") } } });
      }
    },
    getAllTools: () => [],
    registerToolRenderer(value: ToolRendererResolver) { resolver = value; },
  } as unknown as ExtensionAPI;
  const config = { ...DEFAULT_TOOL_DISPLAY_CONFIG, bashCollapsedLines: 0 };
  registerToolDisplayOverrides(api, () => config);
  registerTranscriptActivity(api, () => config.groupTranscriptActivity);
  reportTheme();

  try {
    const chat = new Container();
    const requestRender = t.mock.fn();
    const ui = { requestRender };
    const host = Object.create(InteractiveMode.prototype);
    const session = {
      isStreaming: true,
      extensionRunner: { resolveToolRenderers: (...args: Parameters<ToolRendererResolver>) => resolver(...args) },
      getToolDefinition: () => undefined,
    };
    Object.defineProperties(host, {
      chatContainer: { value: chat },
      toolOutputExpanded: { value: false, writable: true },
      themeController: { value: {
        terminalColors: { background: { r: 255, g: 255, b: 255 } },
        getTerminalTheme: () => "light",
      } },
      ui: { value: ui },
      session: { value: session },
      getMarkdownThemeWithSettings: { value: getMarkdownTheme },
      getMarkdownTransformers: { value: () => [] },
      outputPad: { value: 1 },
    });
    const render = (width = 100) => chat.render(width).map((line) => stripVTControlCharacters(line).trimEnd());
    const click = (needle: string) => {
      const lines = render();
      const y = lines.findIndex((line) => line.includes(needle));
      assert.ok(y >= 0, `Missing ${needle}`);
      const x = lines[y].indexOf(lines[y].trimStart());
      assert.equal(chat.handleMouse({
        type: "click", button: "left", x, y, width: 100, height: lines.length,
        screenX: x, screenY: y, shift: false, alt: false, ctrl: false,
      })?.handled, true);
    };
    const markdownTheme = getMarkdownTheme();
    const assistant = (content: unknown[], stopReason = "stop") => new AssistantMessageComponent(
      { role: "assistant", content, stopReason } as never,
      false, markdownTheme, "Thinking…", 1, [], undefined, "2026-12-01T12:00:09Z",
    );
    const tool = (name: string, id: string, args: object) => new ToolExecutionComponent(
      name, id, args, {}, host.getRegisteredToolDefinition(name), ui as never, process.cwd(),
    );

    host.getRegisteredToolDefinition("read");
    host.addMessageToChat({ role: "user", content: "Check the work", timestamp: Date.now() - 1000 });
    assert.match(render().join("\n"), /▾ Turn · running · 1s/);
    const beforeFirstTool = requestRender.mock.callCount();
    t.mock.timers.tick(1000);
    assert.ok(requestRender.mock.callCount() > beforeFirstTool);
    assert.match(render().join("\n"), /▾ Turn · running · 2s/);
    chat.addChild(assistant([{ type: "text", text: "I will check the work." }]));
    chat.addChild(assistant([
      { type: "thinking", thinking: "Consider the first file." },
      { type: "toolCall", id: "read", name: "read", arguments: { path: "example.txt" } },
    ], "toolUse"));
    const read = tool("read", "read", { path: "example.txt" });
    t.mock.timers.tick(1000);
    read.updateResult({ content: [{ type: "text", text: "file contents" }], isError: false });
    chat.addChild(read);
    chat.addChild(assistant([{ type: "toolCall", id: "bash", name: "bash", arguments: {} }], "toolUse"));
    const bash = tool("bash", "bash", { command: "printf start\nprintf end" });
    chat.addChild(bash);
    assert.match(render().join("\n"), /▸ 2 calls · 1 pending$/m);
    t.mock.timers.tick(1000);
    bash.markExecutionStarted();

    assert.match(render().join("\n"), /I will check the work\.\n +▸ 2 calls · running \$ printf start …$/m);
    assert.match(chat.render(100).find((line) => line.includes("2 calls")) ?? "", /\x1b\[38;2;96;103;115m▸ 2 calls/);
    assert.doesNotMatch(render().join("\n"), /printf end|read example\.txt/);
    const beforeTick = requestRender.mock.callCount();
    t.mock.timers.tick(2000);
    assert.ok(requestRender.mock.callCount() > beforeTick);
    assert.match(render().join("\n"), /▾ Turn · running · 6s[\s\S]*▸ 2 calls · running \$ printf start …$/m);
    click("2 calls");
    assert.match(render().join("\n"), /▾ Tools · 1 read · 1 command · 1 running$/m);
    assert.match(render().join("\n"), /done · read example\.txt/);
    assert.match(render().join("\n"), /running · \$ printf start …/);
    const commandRow = chat.render(100).find((line) => line.includes("printf start"));
    assert.match(commandRow ?? "", /\x1b\[38;2;0;95;175mrunning\x1b\[39m · \x1b\[38;2;95;95;135m\$\x1b\[39m printf start/);
    assert.doesNotMatch(render().join("\n"), /printf end/);
    click("Turn · running");
    assert.doesNotMatch(render().join("\n"), /printf start/);
    click("Turn · running");
    click("1 read · 1 command");
    bash.updateResult({ content: [{ type: "text", text: "command output" }], isError: false, durationMs: 1200 });
    const answer = assistant([]);
    const stream = (content: unknown[], metadata: object = {}) =>
      ({ role: "assistant", stopReason: "pending", content, ...metadata } as never);
    chat.addChild(answer);
    answer.updateContent(stream([{ type: "text", text: " " }]), true);
    assert.match(render().join("\n"), /▾ Turn · running · 6s/);
    const finalStart = { api: "openai-responses", stopReason: "stop" };
    answer.updateContent(stream([{ type: "text", text: "The check" }], finalStart), true);
    const firstText = render().join("\n");
    assert.match(firstText, /▸ Turn · running · 6s · 2 actions\n\n The check$/m);
    assert.doesNotMatch(firstText, /2 calls|I will check the work/);
    click("Turn · running");
    const finalEnd = { ...finalStart, rawStopReason: "completed" };
    answer.updateContent(stream([{ type: "text", text: "The check is complete." }], finalEnd), true);
    assert.match(render().join("\n"), /▾ Turn · running · 6s[\s\S]*▸ 2 calls\n[\s\S]*The check is complete\./);
    click("Turn · running");
    t.mock.timers.tick(5000);
    assert.match(render().join("\n"), /▸ Turn · running · 11s · 2 actions\n\n The check is complete\.$/m);

    answer.updateContent(stream([{ type: "text", text: "The check is complete." }], finalEnd), false);
    session.isStreaming = false;
    const collapsed = render().join("\n");
    assert.match(collapsed, /▸ Turn · 11s · 2 actions$/m);
    assert.match(collapsed, /Check the work\n\n ▸ Turn[^\n]+\n\n The check is complete/);
    assert.match(collapsed, /The check is complete/);
    assert.doesNotMatch(collapsed, /I will check the work|printf start/);
    const afterSettlement = requestRender.mock.callCount();
    t.mock.timers.tick(5000);
    assert.equal(requestRender.mock.callCount(), afterSettlement);
    assert.equal(render().join("\n"), collapsed);
    session.isStreaming = true;
    assert.equal(render().join("\n"), collapsed, "a new run must wait for its prompt before opening a turn");
    session.isStreaming = false;
    click("Turn · 11s · 2 actions");
    click("2 calls");
    const expanded = render();
    assert.match(expanded.join("\n"), /done · \$ printf start/);
    const indent = (needle: string) => expanded.find((line) => line.includes(needle))?.search(/\S/);
    assert.deepEqual([indent("Turn ·"), indent("Tools ·"), indent("read example.txt")], [1, 3, 5]);
    click("read example.txt");
    assert.match(render().join("\n"), /file contents/);
    click("$ printf start");
    assert.match(render().join("\n"), /printf end[\s\S]*command output/);
    assert.ok(render(16).every((line) => visibleWidth(line) <= 16));
    click("Turn · 11s · 2 actions");
    assert.equal(render().join("\n"), collapsed);
    assert.ok(chat.children.includes(bash), "Pi retains its native tool row");
    bash.updateResult({ content: [{ type: "text", text: "command failed" }], isError: true });
    click("Turn · 11s · 2 actions");
    click("1 read · 1 command");
    assert.match(render().join("\n"), /▸ 2 calls · 1 failed$/m);

    session.isStreaming = true;
    host.addMessageToChat({ role: "user", content: "Check more files", timestamp: Date.now() });
    let pending: ToolExecutionComponent;
    for (let i = 1; i <= 10; i++) {
      const row = tool("read", `batch-${i}`, { path: `batch-${i}.txt` });
      if (i === 4) pending = row;
      else row.updateResult({ content: [{ type: "text", text: "result" }], isError: i === 3 });
      chat.addChild(row);
    }
    assert.match(render(35).join("\n"), /▸ 10 calls · 1 failed/);
    click("10 calls");
    const overview = render().join("\n");
    assert.match(overview, /▸ 2 earlier calls[\s\S]*failed · read batch-3\.txt[\s\S]*pending · read batch-4\.txt[\s\S]*done · read batch-10\.txt/);
    assert.doesNotMatch(overview, /batch-[12]\.txt/);
    click("2 earlier calls");
    assert.match(render().join("\n"), /batch-1\.txt[\s\S]*batch-2\.txt[\s\S]*batch-3\.txt/);

    const progress = assistant([]);
    chat.addChild(progress);
    progress.updateContent(stream([{ type: "text", text: "I found the files." }]), true);
    assert.match(render().join("\n"), /▾ Turn · running · 0s · 10 actions/);
    pending.updateResult({ content: [{ type: "text", text: "result" }], isError: false });
    progress.updateContent(stream([{
      type: "text", text: "I found the files.", textSignature: JSON.stringify({ v: 1, id: "msg_123", phase: "commentary" }),
    }]), true);
    assert.match(render().join("\n"), /▾ Turn · running · 0s · 10 actions/);
    const unconfirmed = [{ type: "text", text: "I found the files. I will check another one." }];
    progress.updateContent(stream(unconfirmed, { api: "openai-codex-responses" }), true);
    assert.match(render().join("\n"), /▾ Turn · running · 0s · 10 actions/);
    progress.updateContent(stream(unconfirmed, { api: "openai-completions", stopReason: "stop" }), true);
    assert.match(render().join("\n"), /▾ Turn · running · 0s · 10 actions/);
    progress.updateContent(stream(unconfirmed, finalEnd), false);
    assert.match(render().join("\n"), /▾ Turn · running · 0s · 10 actions/);
    progress.updateContent(stream([{
      type: "text", text: "Here is what I found.", textSignature: JSON.stringify({ v: 1, id: "msg_456", phase: "final_answer" }),
    }]), true);
    assert.match(render().join("\n"), /▸ Turn · running · 0s · 10 actions · 1 failed\n\n Here is what I found\./);
    progress.updateContent(stream([
      { type: "text", text: "Here is what I found." },
      { type: "toolCall", id: "another", name: "read", arguments: { path: "more.txt" } },
    ]), true);
    const another = tool("read", "another", { path: "more.txt" });
    chat.addChild(another);
    assert.match(render().join("\n"), /▾ Turn · running · 0s · 11 actions[\s\S]*   Here is what I found\./);

    another.updateResult({ content: [{ type: "text", text: "result" }], isError: false });
    const unmarkedAnswer = assistant([]);
    chat.addChild(unmarkedAnswer);
    const body = [{ type: "text", text: "All checks are complete." }];
    unmarkedAnswer.updateContent(stream(body, { api: "anthropic-messages" }), true);
    assert.match(render().join("\n"), /▾ Turn · running · 0s · 11 actions/);
    unmarkedAnswer.updateContent(stream(body, { api: "anthropic-messages", stopReason: "stop" }), false);
    assert.match(render().join("\n"), /▾ Turn · running · 0s · 11 actions/);
    session.isStreaming = false;
    assert.match(render().join("\n"), /▸ Turn · 0s · 11 actions · 1 failed\n\n All checks are complete\.$/m);
  } finally {
    disposeAll();
    resetDisposed();
  }
});

test("compaction keeps the active transcript in order with an expandable marker", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-01T12:00:00Z") });
  initTheme("dark");
  resetDisposed();
  registerTranscriptActivity({ on() {}, registerToolRenderer() {} } as unknown as ExtensionAPI, () => true);

  try {
    const manager = SessionManager.inMemory(process.cwd());
    const user = (text: string) => manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
    const reply = (text: string) => manager.appendMessage({
      role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: Date.now(),
    } as never);
    const oldPrompt = user("Original question");
    manager.appendMessage({
      role: "assistant", stopReason: "toolUse", timestamp: Date.now(),
      content: [{ type: "toolCall", id: "read-original", name: "read", arguments: { path: "original.txt" } }],
    } as never);
    t.mock.timers.tick(6000);
    manager.appendMessage({
      role: "toolResult", toolCallId: "read-original", toolName: "read", isError: false, timestamp: Date.now(), durationMs: 4500,
      content: [{ type: "text", text: "Original file contents" }],
    });
    t.mock.timers.tick(3000);
    const originalReply = reply("Original answer");
    user("Inactive branch question");
    manager.branch(originalReply);
    const retained = user("Retained question");
    reply("Retained answer");

    const chat = new Container();
    const host = Object.create(InteractiveMode.prototype);
    Object.defineProperties(host, {
      chatContainer: { value: chat },
      isInitialized: { value: true },
      session: { value: {
        isStreaming: false,
        extensionRunner: { resolveToolRenderers() {}, getMessageRenderer() {} },
        getToolDefinition() {},
      } },
      sessionManager: { value: manager },
      toolOutputExpanded: { value: false },
      settingsManager: { value: {
        getNotices: () => ({}), getShowTerminalProgress: () => false,
        getShowImages: () => false, getImageWidthCells: () => 80, isProjectTrusted: () => true,
      } },
      footer: { value: { invalidate() {} } },
      editor: { value: {} },
      programStatus: { value: { handleEvent() {} } },
      ui: { value: { requestRender() {} } },
      pendingTools: { value: new Map() },
      entriesRenderedByBoundaryCompaction: { value: new Set() },
      getMarkdownThemeWithSettings: { value: getMarkdownTheme },
      getMarkdownTransformers: { value: () => [(markdown: string) => markdown.replace("Manual", "Transformed")] },
      hiddenThinkingLabel: { value: "Thinking…" },
      outputPad: { value: 1 },
      clearStatusIndicator: { value: () => {} },
      flushCompactionQueue: { value: () => {} },
      updateEditorBorderColor: { value: () => {} },
    });
    const render = () => chat.render(100).map((line) => stripVTControlCharacters(line).trimEnd());
    host.renderInitialMessages();

    const summary = "Manual **summary**";
    const firstTokens = 12345;
    manager.appendCompaction(summary, retained, firstTokens);
    const modelContext = manager.buildContextEntries();
    await host.handleEvent({ type: "compaction_end", reason: "manual", result: { summary, tokensBefore: firstTokens } });
    const manual = render().join("\n");
    assert.match(manual, /Original question[\s\S]*Turn · 9s · 1 action[\s\S]*Original answer[\s\S]*Retained answer[\s\S]*▸ Context compacted/);
    assert.doesNotMatch(manual, /Inactive branch question|Manual summary|Transformed summary/);
    assert.deepEqual(manager.buildContextEntries(), modelContext);
    assert.ok(!modelContext.some((entry) => entry.id === oldPrompt));

    const marker = chat.children.find((row) => row instanceof CompactionSummaryMessageComponent);
    assert.ok(marker instanceof CompactionSummaryMessageComponent);
    const click = (y: number) => chat.handleMouse({
      type: "click", button: "left", x: 1, y, width: 100, height: render().length,
      screenX: 1, screenY: y, shift: false, alt: false, ctrl: false,
    });
    const index = render().findIndex((line) => line.includes("Context compacted"));
    assert.equal(render()[index]?.trim(), `▸ Context compacted · ${firstTokens.toLocaleString()} tokens before`);
    assert.equal(click(index)?.handled, true);
    assert.match(render().join("\n"), /▾ Context compacted[^\n]+\n +Transformed summary/);
    marker.setExpanded(false);
    assert.equal(render().join("\n"), manual);
    assert.ok(chat.render(16).every((line) => visibleWidth(line) <= 16));

    const boundary = manager.getEntry(manager.appendCompaction("Boundary summary", null, 23456));
    const later = manager.getEntry(manager.appendCustomMessageEntry("example", "After checkpoint", true));
    await host.handleEvent({ type: "entry_appended", entry: boundary });
    await host.handleEvent({ type: "entry_appended", entry: later });
    const compacted = render().join("\n");
    assert.match(compacted, /Original answer[\s\S]*Retained answer[\s\S]*Context compacted[^\n]+\n[\s\S]*Context compacted[^\n]+\n[\s\S]*After checkpoint/);
    assert.equal(compacted.match(/After checkpoint/g)?.length, 1);
    assert.equal(compacted.match(/Context compacted/g)?.length, 2);

    host.rebuildChatFromMessages();
    assert.equal(render().join("\n"), compacted);
    chat.clear();
    host.renderInitialMessages();
    assert.ok(render().join("\n").startsWith(compacted));
    const turnIndex = render().findIndex((line) => line.includes("Turn · 9s · 1 action"));
    assert.equal(click(turnIndex)?.handled, true);
    assert.match(render().join("\n"), /▸ 1 call$/m);
  } finally {
    disposeAll();
    resetDisposed();
  }
});
