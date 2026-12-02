import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
  AssistantMessageComponent,
  InteractiveMode,
  ToolExecutionComponent,
  UserMessageComponent,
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

test("Pi transcript activity folds the turn, tool group, and command independently", () => {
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
    const ui = { requestRender() {} };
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
    chat.addChild(new UserMessageComponent("Check the work", markdownTheme, 1, [], "prompt", "2026-12-01T12:00:00Z"));
    assert.match(render().join("\n"), /▾ Turn · running/);
    chat.addChild(assistant([{ type: "text", text: "I will check the work." }]));
    chat.addChild(assistant([
      { type: "thinking", thinking: "Consider the first file." },
      { type: "toolCall", id: "read", name: "read", arguments: { path: "example.txt" } },
    ], "toolUse"));
    const read = tool("read", "read", { path: "example.txt" });
    read.updateResult({ content: [{ type: "text", text: "file contents" }], isError: false });
    chat.addChild(read);
    chat.addChild(assistant([{ type: "toolCall", id: "bash", name: "bash", arguments: {} }], "toolUse"));
    const bash = tool("bash", "bash", { command: "printf start\nprintf end" });
    chat.addChild(bash);
    bash.markExecutionStarted();

    assert.match(render().join("\n"), /▾ Tools · 1 read · 1 command · 1 active/);
    assert.match(render().join("\n"), /done · read example\.txt/);
    assert.match(render().join("\n"), /running · \$ printf start …/);
    const commandRow = chat.render(100).find((line) => line.includes("printf start"));
    assert.match(commandRow ?? "", /\x1b\[38;2;0;95;175mrunning\x1b\[39m · \x1b\[38;2;95;95;135m\$\x1b\[39m printf start/);
    assert.doesNotMatch(render().join("\n"), /printf end/);
    click("Turn · running");
    assert.doesNotMatch(render().join("\n"), /printf start/);
    click("Turn · running");
    bash.updateResult({ content: [{ type: "text", text: "command output" }], isError: false, durationMs: 1200 });
    chat.addChild(assistant([{ type: "text", text: "The check is complete." }]));
    const continued = render().join("\n");
    assert.match(continued, /▾ Turn · running[\s\S]*▸ Tools · 1 read · 1 command[\s\S]*The check is complete\./);
    assert.doesNotMatch(continued, /printf start/);
    click("1 read · 1 command");
    assert.match(render().join("\n"), /▾ Turn · running[\s\S]*printf start/);

    session.isStreaming = false;
    const collapsed = render().join("\n");
    assert.match(collapsed, /▸ Turn · 2 actions$/m);
    assert.match(collapsed, /Check the work\n\n ▸ Turn[^\n]+\n\n The check is complete/);
    assert.match(collapsed, /The check is complete/);
    assert.doesNotMatch(collapsed, /I will check the work|printf start/);
    session.isStreaming = true;
    assert.equal(render().join("\n"), collapsed, "a new run must wait for its prompt before opening a turn");
    session.isStreaming = false;
    click("Turn · 2 actions");
    click("1 read · 1 command");
    const expanded = render();
    assert.match(expanded.join("\n"), /done · \$ printf start/);
    const indent = (needle: string) => expanded.find((line) => line.includes(needle))?.search(/\S/);
    assert.deepEqual([indent("Turn ·"), indent("Tools ·"), indent("read example.txt")], [1, 3, 5]);
    click("read example.txt");
    assert.match(render().join("\n"), /file contents/);
    click("$ printf start");
    assert.match(render().join("\n"), /printf end[\s\S]*command output/);
    assert.ok(render(16).every((line) => visibleWidth(line) <= 16));
    click("Turn · 2 actions");
    assert.equal(render().join("\n"), collapsed);
    assert.ok(chat.children.includes(bash), "Pi retains its native tool row");
  } finally {
    disposeAll();
    resetDisposed();
  }
});
