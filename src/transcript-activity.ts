import { stripVTControlCharacters } from "node:util";
import {
  AssistantMessageComponent,
  CompactionSummaryMessageComponent,
  InteractiveMode,
  SkillInvocationMessageComponent,
  ToolExecutionComponent,
  UserMessageComponent,
  type ExtensionAPI,
  type ExtensionUIContext,
  type MarkdownTransformer,
  type MessageStartEvent,
  type SessionEntry,
  type SessionManager,
  type Theme,
  type ThemeAppearance,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, MouseRegion, Spacer, parseColor, truncateToWidth, type Component, type MarkdownTheme, type TerminalColors } from "@earendil-works/pi-tui";
import { registerCleanup } from "./disposable.js";
import { formatElapsed, shortenPath } from "./render-utils.js";
import { getTextField } from "./tool-metadata.js";

// Pi 1.7's renderer resolver is per row. These display-only fields let the
// transcript group its existing rows while Pi keeps managing their lifecycle.
interface InteractiveTranscript {
  chatContainer: Container;
  toolOutputExpanded: boolean;
  session: { isStreaming: boolean };
  sessionManager: Pick<SessionManager, "getBranch">;
  themeController?: { terminalColors?: TerminalColors; getTerminalTheme(): ThemeAppearance };
  ui: { requestRender(): void };
  getRegisteredToolDefinition(name: string): ToolRenderers | undefined;
  createExtensionUIContext(): ExtensionUIContext;
  addMessageToChat(message: MessageStartEvent["message"], options?: { messageId?: string; timestamp?: string; populateHistory?: boolean }): void;
  renderSessionEntries(entries: SessionEntry[], options?: { updateFooter?: boolean; populateHistory?: boolean }): void;
}

interface ToolRowState {
  toolName: string;
  toolCallId: string;
  args: unknown;
  expanded: boolean;
  isPartial: boolean;
  executionStarted: boolean;
  result?: { isError?: boolean; timestamp?: number };
}

interface TurnTiming {
  startedAt: number;
  endedAt?: number;
}

interface BatchCall {
  row: ToolExecutionComponent;
  preamble?: AssistantMessageComponent;
}

const RECENT_TOOL_CALLS = 5;

interface AssistantRowState {
  isStreaming: boolean;
  hasToolCalls: boolean;
  lastMessage?: {
    api?: string;
    stopReason: string;
    rawStopReason?: string;
    content: { type: string; text?: string; textSignature?: string }[];
  };
}

interface CompactionRowState {
  expanded: boolean;
  message: { tokensBefore: number; summary: string };
  markdownTheme: MarkdownTheme;
  markdownTransformers: readonly MarkdownTransformer[];
  messageId?: string;
  timestamp?: string;
}

function compactionState(row: CompactionSummaryMessageComponent): CompactionRowState {
  return row as unknown as CompactionRowState;
}

function compactionMarkdown(state: CompactionRowState): Markdown {
  return new Markdown(state.message.summary, 0, 0, state.markdownTheme, undefined, {
    transform(markdown, availableWidth) {
      const context = {
        messageType: "summary" as const, isStreaming: false, availableWidth,
        messageId: state.messageId, timestamp: state.timestamp,
      };
      for (const transform of state.markdownTransformers) {
        try {
          const next = transform(markdown, context);
          if (typeof next === "string") markdown = next;
        } catch {
          // As in Pi, one transformer failure should not hide the summary.
        }
      }
      return markdown;
    },
  });
}

function toolState(row: ToolExecutionComponent): ToolRowState {
  return row as unknown as ToolRowState;
}

function isPrompt(row: Component): boolean {
  return row instanceof UserMessageComponent || row instanceof SkillInvocationMessageComponent;
}

function savedMessageTime(row: Component): number | undefined {
  const timestamp = Date.parse((row as Component & { timestamp?: string }).timestamp ?? "");
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

function hasVisibleReply(state: AssistantRowState): boolean {
  return state.lastMessage?.content.some((block) => block.type === "text" && Boolean(block.text?.trim())) ?? false;
}

function isFinalReply(row: AssistantMessageComponent): boolean {
  const state = row as unknown as AssistantRowState;
  const message = state.lastMessage;
  if (state.isStreaming || state.hasToolCalls || !message) {
    return false;
  }
  return ["error", "aborted", "length"].includes(message.stopReason)
    || (message.stopReason === "stop" && hasVisibleReply(state));
}

function hasStartedReply(row: AssistantMessageComponent, alreadyConfirmed: boolean): boolean {
  const state = row as unknown as AssistantRowState;
  const message = state.lastMessage;
  if (!message || state.hasToolCalls || message.stopReason === "toolUse") return false;
  const text = message.content.findLast((block) => block.type === "text" && block.text?.trim());
  if (!text) return false;
  if (text.textSignature?.startsWith("{")) {
    try {
      const { v, phase } = JSON.parse(text.textSignature);
      if (v === 1 && (phase === "commentary" || phase === "final_answer")) return phase === "final_answer";
    } catch {
      // Older or incomplete signatures have no phase information.
    }
  }
  if (alreadyConfirmed) return true;

  // Pi's Responses adapters switch from pending to stop as soon as a final-answer item starts.
  // Once a terminal event supplies rawStopReason, stop alone no longer identifies a phase.
  return state.isStreaming && message.stopReason === "stop" && message.rawStopReason === undefined
    && (message.api === "openai-responses" || message.api === "openai-codex-responses" || message.api === "azure-openai-responses");
}

function leadsIntoTools(rows: readonly Component[], i: number): boolean {
  if (!(rows[i] instanceof AssistantMessageComponent) || !(rows[i + 1] instanceof ToolExecutionComponent)) {
    return false;
  }
  const state = rows[i] as unknown as AssistantRowState;
  return state.hasToolCalls && !hasVisibleReply(state);
}

const actionColors = {
  read: "blue",
  search: "blue",
  command: "slate",
  change: "teal",
  "tool call": "plum",
} as const;

const statusColors = {
  done: "green",
  failed: "red",
  pending: "amber",
  running: "blue",
} as const;

const activityPalettes = {
  light: {
    violet: "#5f00af", blue: "#005faf", green: "#005f00", red: "#af0000",
    amber: "#875f00", teal: "#005f5f", plum: "#870087", slate: "#5f5f87", secondary: "#606773",
  },
  dark: {
    violet: "#af87ff", blue: "#5fafff", green: "#5fd787", red: "#ff8787",
    amber: "#ffd75f", teal: "#5fd7d7", plum: "#df87df", slate: "#afafd7", secondary: "#9099a7",
  },
  // Mid-tone colors stay legible when the terminal cannot report its background.
  fallback: {
    violet: "#875fd7", blue: "#005fff", green: "#00875f", red: "#d7005f",
    amber: "#af5f00", teal: "#008787", plum: "#af5faf", slate: "#767676", secondary: "#767676",
  },
};

type ActivityHue = keyof typeof activityPalettes.light;
type PaintActivity = (text: string, hue: ActivityHue, bold?: boolean) => string;

function actionLabel(tool: ToolRowState): keyof typeof actionColors {
  switch (tool.toolName) {
    case "read": return "read";
    case "grep":
    case "find":
    case "ls": return "search";
    case "bash":
    case "powershell": return "command";
    case "edit":
    case "write": return "change";
    default: return "tool call";
  }
}

function toolBatchTitle(open: boolean, tools: ToolRowState[], paint: PaintActivity): string {
  const counts = new Map<string, number>();
  const running: ToolRowState[] = [];
  let pending = 0;
  let failed = 0;
  for (const tool of tools) {
    if (open) {
      const action = actionLabel(tool);
      counts.set(action, (counts.get(action) ?? 0) + 1);
    }
    if (tool.isPartial) {
      if (tool.executionStarted) running.push(tool);
      else pending++;
    }
    if (tool.result?.isError) failed++;
  }
  const status: string[] = [];
  const failure = failed ? paint(`${failed} failed`, "red") : undefined;
  if (!open && failure) status.push(failure);
  if (running.length === 1 && !open) {
    const tool = running[0];
    const { name, target } = toolPreview(tool);
    const preview = truncateToWidth([name, target].filter(Boolean).join(" "), 34, "…");
    status.push(`${paint("running", "blue")} ${paint(preview, "secondary")}`);
  } else if (running.length) {
    status.push(paint(`${running.length} running`, "blue"));
  }
  if (pending) status.push(paint(`${pending} pending`, "amber"));
  if (open && failure) status.push(failure);

  if (open) {
    const categories = [...counts].map(([action, count]) => {
      const plural = action === "search" ? "searches" : `${action}s`;
      return `${count} ${count === 1 ? action : plural}`;
    });
    return sectionTitle(true, "Tools", [...categories, ...status], paint);
  }

  const label = `▸ ${tools.length} ${tools.length === 1 ? "call" : "calls"}`;
  const summary = paint(label, "secondary");
  return ` ${[summary, ...status].join(paint(" · ", "secondary"))}`;
}

function singleLine(text: string): string {
  return stripVTControlCharacters(text).replace(/[\x00-\x1f\x7f]/g, " ").trim();
}

function toolPreview(tool: ToolRowState): { name: string; target: string } {
  const path = shortenPath(getTextField(tool.args, "path") ?? getTextField(tool.args, "file_path"));
  const isCommand = actionLabel(tool) === "command";
  const command = getTextField(tool.args, "command") ?? getTextField(tool.args, "script") ?? "…";
  const firstBreak = command.search(/[\r\n]/);
  const commandPreview = firstBreak === -1 ? command : `${command.slice(0, firstBreak)} …`;
  const pattern = getTextField(tool.args, "pattern") ?? getTextField(tool.args, "query");
  return {
    name: singleLine(isCommand ? "$" : tool.toolName),
    target: singleLine(isCommand ? commandPreview : [pattern, path].filter(Boolean).join(" ")),
  };
}

function toolLabel(tool: ToolRowState, paint: PaintActivity): string {
  const { name, target } = toolPreview(tool);
  const status = tool.isPartial
    ? tool.executionStarted ? "running" : "pending"
    : tool.result?.isError ? "failed" : "done";
  return `${paint(status, statusColors[status])} · ${paint(name, actionColors[actionLabel(tool)])}${target ? ` ${target}` : ""}`;
}

function sectionTitle(open: boolean, title: "Turn" | "Tools", details: string[], paint: PaintActivity): string {
  const marker = open ? "▾" : "▸";
  const label = paint(`${marker} ${title}`, title === "Turn" ? "violet" : "blue", true);
  return ` ${[label, ...details].join(" · ")}`;
}

class ActivityInset extends Box {
  private inset = 0;

  constructor() {
    super(0, 0);
  }

  override render(width: number): readonly string[] {
    const inset = width >= 32 ? 2 : width >= 12 ? 1 : 0;
    if (inset !== this.inset) {
      this.inset = inset;
      this.setPaddingX(inset);
    }
    return super.render(width);
  }
}

class ActivityGap implements Component {
  constructor(private readonly previous: Component) {}

  render(width: number): readonly string[] {
    const last = this.previous.render(width).at(-1);
    return last && stripVTControlCharacters(last).trim() ? [""] : [];
  }

  invalidate(): void {}
}

class Disclosure extends Container {
  private title = "";
  private readonly heading: MouseRegion;
  private readonly body = new ActivityInset();

  constructor(toggle: () => void) {
    super();
    this.heading = new MouseRegion({
      render: (width) => width > 0 ? [truncateToWidth(this.title, width, "…")] : [],
      invalidate() {},
    }, (event) => {
      if (event.type !== "click" || event.button !== "left") return undefined;
      toggle();
      return { handled: true };
    });
  }

  update(title: string, details: Component[], open: boolean): this {
    this.title = title;
    this.body.children = details;
    this.children = open ? [this.heading, this.body] : [this.heading];
    return this;
  }
}

function attachActivityView(
  host: InteractiveTranscript,
  isEnabled: () => boolean,
  getTheme: () => Theme | undefined,
  toolEndTimes: ReadonlyMap<string, number>,
  promptTimes: WeakMap<Component, number>,
): () => void {
  const chat = host.chatContainer;
  const originalRender = chat.render;
  const originalMouse = chat.handleMouse;
  const renderDescriptor = Object.getOwnPropertyDescriptor(chat, "render");
  const mouseDescriptor = Object.getOwnPropertyDescriptor(chat, "handleMouse");
  const view = new Container();
  const items = new WeakMap<ToolExecutionComponent, Disclosure>();
  const groups = new WeakMap<ToolExecutionComponent, Disclosure>();
  const earlierGroups = new WeakMap<ToolExecutionComponent, Disclosure>();
  const expandedEarlier = new WeakSet<ToolExecutionComponent>();
  const turns = new WeakMap<Component, Disclosure>();
  const turnTimings = new WeakMap<Component, TurnTiming>();
  const streamingReplies = new WeakMap<Component, AssistantMessageComponent>();
  const compactions = new WeakMap<CompactionSummaryMessageComponent, Disclosure>();
  const compactionSummaries = new WeakMap<Component[], Markdown>();
  const gaps = new WeakMap<Component, ActivityGap>();
  const liveDefaults = new WeakMap<Component, boolean>();
  const settledPrompts = new WeakSet<Component>();
  let selections = new WeakMap<Component, boolean>();
  let liveSelections = new WeakMap<Component, boolean>();
  let runningPrompt: Component | undefined;
  let toolsExpanded = host.toolOutputExpanded;
  let showingActivity = false;
  let hasRunningTurn = false;
  let elapsedTimer: ReturnType<typeof setInterval> | undefined;
  let palette = activityPalettes.fallback;

  const paint: PaintActivity = (text, hue, bold) =>
    getTheme()?.style(text, { fg: parseColor(palette[hue]), bold }) ?? text;

  const isOpen = (anchor: Component) => {
    const liveDefault = liveDefaults.get(anchor);
    return liveDefault === undefined
      ? selections.get(anchor) ?? toolsExpanded
      : liveSelections.get(anchor) ?? liveDefault;
  };
  const toggle = (anchor: Component) => {
    const choices = liveDefaults.has(anchor) ? liveSelections : selections;
    choices.set(anchor, !isOpen(anchor));
    host.ui.requestRender();
  };

  function markLive(anchor: Component, live: boolean, defaultOpen = true): void {
    if (live) liveDefaults.set(anchor, defaultOpen);
    else liveDefaults.delete(anchor);
  }

  function updateElapsedTimer(needed: boolean): void {
    if (needed && !elapsedTimer) {
      elapsedTimer = setInterval(() => host.ui.requestRender(), 1000);
      elapsedTimer.unref();
    } else if (!needed && elapsedTimer) {
      clearInterval(elapsedTimer);
      elapsedTimer = undefined;
    }
  }

  function gapAfter(row: Component): ActivityGap {
    let gap = gaps.get(row);
    if (!gap) {
      gap = new ActivityGap(row);
      gaps.set(row, gap);
    }
    return gap;
  }

  function compactionMarker(row: CompactionSummaryMessageComponent): Disclosure {
    let marker = compactions.get(row);
    if (!marker) {
      marker = new Disclosure(() => {
        row.setExpanded(!compactionState(row).expanded);
        host.ui.requestRender();
      });
      compactions.set(row, marker);
    }
    const state = compactionState(row);
    const caret = state.expanded ? "▾" : "▸";
    const label = paint(`${caret} Context compacted`, "teal", true);
    const title = ` ${label} · ${state.message.tokensBefore.toLocaleString()} tokens before`;
    if (!state.expanded) return marker.update(title, [], false);
    // Pi replaces the child array when it rebuilds the summary for a theme change or toggle.
    let summary = compactionSummaries.get(row.children);
    if (!summary) {
      summary = compactionMarkdown(state);
      compactionSummaries.set(row.children, summary);
    }
    return marker.update(title, [summary], true);
  }

  function renderCall({ row, preamble }: BatchCall): Component[] {
    let item = items.get(row);
    const state = toolState(row);
    if (!item) {
      item = new Disclosure(() => {
        row.setExpanded(!toolState(row).expanded);
        host.ui.requestRender();
      });
      items.set(row, item);
    }
    const marker = state.expanded ? "▾" : "▸";
    item.update(` ${marker} ${toolLabel(state, paint)}`, [row], state.expanded);
    return preamble ? [preamble, item] : [item];
  }

  function isCompletedSummary({ row }: BatchCall): boolean {
    const state = toolState(row);
    return !state.isPartial && !state.expanded && !state.result?.isError;
  }

  function batchDetails(calls: BatchCall[]): Component[] {
    const firstRecent = toolsExpanded ? 0 : Math.max(0, calls.length - RECENT_TOOL_CALLS);
    const details: Component[] = [];
    for (let i = 0; i < calls.length;) {
      const start = i;
      while (i < firstRecent && isCompletedSummary(calls[i])) i++;
      if (i - start < 2) {
        details.push(...renderCall(calls[start]));
        i = start + 1;
        continue;
      }
      const anchor = calls[start].row;
      let earlier = earlierGroups.get(anchor);
      if (!earlier) {
        earlier = new Disclosure(() => {
          if (expandedEarlier.has(anchor)) expandedEarlier.delete(anchor);
          else expandedEarlier.add(anchor);
          host.ui.requestRender();
        });
        earlierGroups.set(anchor, earlier);
      }
      const open = expandedEarlier.has(anchor);
      const label = paint(`${open ? "▾" : "▸"} ${i - start} earlier calls`, "secondary");
      details.push(earlier.update(` ${label}`, open ? calls.slice(start, i).flatMap(renderCall) : [], open));
    }
    return details;
  }

  function groupTools(rows: readonly Component[], live = false): Component[] {
    const display: Component[] = [];
    for (let i = 0; i < rows.length;) {
      const start = i;
      const anchor = leadsIntoTools(rows, i) ? rows[i + 1] : rows[i];
      if (!(anchor instanceof ToolExecutionComponent)) {
        display.push(rows[i++]);
        continue;
      }
      const calls: BatchCall[] = [];
      for (; rows[i] instanceof ToolExecutionComponent || leadsIntoTools(rows, i); i++) {
        const row = rows[i];
        if (row instanceof ToolExecutionComponent) {
          const previous = rows[i - 1];
          const preamble = i > start && previous instanceof AssistantMessageComponent ? previous : undefined;
          calls.push({ row, preamble });
        }
      }
      const batch = calls.map(({ row }) => toolState(row));
      markLive(anchor, live, toolsExpanded);
      const open = isOpen(anchor);
      const details = open ? batchDetails(calls) : [];
      let group = groups.get(anchor);
      if (!group) {
        group = new Disclosure(() => toggle(anchor));
        groups.set(anchor, group);
      }
      const title = toolBatchTitle(open, batch, paint);
      display.push(group.update(title, details, open));
    }
    return display;
  }

  function groupTurn(prompt: Component, rows: Component[], currentRun: boolean): Component[] {
    const last = rows.findLast((row) => row instanceof AssistantMessageComponent || row instanceof ToolExecutionComponent);
    const final = last instanceof AssistantMessageComponent && isFinalReply(last) ? last : undefined;
    const calls = rows.filter((row) => row instanceof ToolExecutionComponent);
    const now = Date.now();
    const promptTime = promptTimes.get(prompt) ?? savedMessageTime(prompt);
    let timing = turnTimings.get(prompt);
    // Pi can mark a new run busy before its prompt is added to the chat.
    const live = currentRun && (runningPrompt === prompt || (!final && !settledPrompts.has(prompt)));
    const previousReply = streamingReplies.get(prompt);
    const reply = live && calls.length > 0 && last instanceof AssistantMessageComponent
      && calls.every((row) => !toolState(row).isPartial) && hasStartedReply(last, last === previousReply) ? last : undefined;
    if (live) {
      runningPrompt = prompt;
      hasRunningTurn = true;
      if (reply !== previousReply) {
        if (reply) streamingReplies.set(prompt, reply);
        else streamingReplies.delete(prompt);
        liveSelections.delete(prompt);
      }
      if (!timing) {
        timing = { startedAt: promptTime ?? now };
        turnTimings.set(prompt, timing);
      }
    } else if (runningPrompt === prompt) {
      runningPrompt = undefined;
      if (timing) timing.endedAt = now;
      const reopened = Boolean(previousReply) && liveSelections.get(prompt) === true;
      streamingReplies.delete(prompt);
      liveSelections = new WeakMap();
      settledPrompts.add(prompt);
      selections.set(prompt, reopened);
    }
    markLive(prompt, live, !reply);

    const visibleReply = live ? reply : final;
    const finalIndex = visibleReply ? rows.indexOf(visibleReply) : rows.length;
    const activity = rows.slice(0, finalIndex);
    if (!live && !calls.length) return groupTools(rows);
    const failures = calls.filter((row) => toolState(row).result?.isError).length;
    const open = isOpen(prompt);
    let turn = turns.get(prompt);
    if (!turn) {
      turn = new Disclosure(() => toggle(prompt));
      turns.set(prompt, turn);
    }
    const details: string[] = [];
    if (live) details.push(paint("running", "blue"));
    const startedAt = timing?.startedAt ?? promptTime;
    const endedAt = live ? now : timing?.endedAt ?? (last instanceof ToolExecutionComponent
      ? toolEndTimes.get(toolState(last).toolCallId) ?? toolState(last).result?.timestamp
      : last && savedMessageTime(last));
    if (startedAt !== undefined && Number.isFinite(endedAt) && endedAt >= startedAt) {
      details.push(formatElapsed(endedAt - startedAt));
    }
    if (calls.length) details.push(`${calls.length} ${calls.length === 1 ? "action" : "actions"}`);
    if (failures) details.push(paint(`${failures} failed`, "red"));
    const title = sectionTitle(open, "Turn", details, paint);
    const notices = open ? [] : activity.filter((row) =>
      !(row instanceof AssistantMessageComponent || row instanceof ToolExecutionComponent || row instanceof Spacer));
    return [
      gapAfter(prompt),
      turn.update(title, open ? groupTools(activity, live) : [], open),
      ...notices,
      ...rows.slice(finalIndex),
    ];
  }

  const render: Container["render"] = (width) => {
    const rows = chat.children;
    const groupActivity = isEnabled();
    hasRunningTurn = false;
    if (!groupActivity) updateElapsedTimer(false);
    showingActivity = groupActivity || rows.some((row) => row instanceof CompactionSummaryMessageComponent);
    if (!showingActivity) return originalRender.call(chat, width);
    const terminal = host.themeController;
    palette = terminal && (terminal.terminalColors?.background || process.env.COLORFGBG)
      ? activityPalettes[terminal.getTerminalTheme()]
      : activityPalettes.fallback;
    if (host.toolOutputExpanded !== toolsExpanded) {
      toolsExpanded = host.toolOutputExpanded;
      selections = new WeakMap();
      liveSelections = new WeakMap();
    }
    if (!groupActivity) {
      view.children = rows.map((row) => row instanceof CompactionSummaryMessageComponent ? compactionMarker(row) : row);
      return view.render(width);
    }
    const display: Component[] = [];
    let prompt: Component | undefined;
    let start = 0;
    for (let i = 0; i <= rows.length; i++) {
      const row = rows[i];
      const isCompaction = row instanceof CompactionSummaryMessageComponent;
      if (row && !isCompaction && !isPrompt(row)) continue;
      const section = rows.slice(start, i);
      const currentRun = i === rows.length && host.session.isStreaming;
      const sectionView = prompt ? groupTurn(prompt, section, currentRun) : groupTools(section, currentRun);
      for (const row of sectionView) display.push(row);
      if (isCompaction) {
        const previous = display.at(-1);
        if (previous && !(previous instanceof Spacer)) display.push(gapAfter(previous));
        display.push(compactionMarker(row));
        prompt = undefined;
      } else if (row) {
        prompt = row;
        display.push(row);
      }
      start = i + 1;
    }
    view.children = display;
    updateElapsedTimer(hasRunningTurn);
    return view.render(width);
  };
  const handleMouse: Container["handleMouse"] = (event) =>
    showingActivity ? view.handleMouse(event) : originalMouse.call(chat, event);
  chat.render = render;
  chat.handleMouse = handleMouse;

  return () => {
    updateElapsedTimer(false);
    if (chat.render === render) {
      if (renderDescriptor) Object.defineProperty(chat, "render", renderDescriptor);
      else delete chat.render;
    }
    if (chat.handleMouse === handleMouse) {
      if (mouseDescriptor) Object.defineProperty(chat, "handleMouse", mouseDescriptor);
      else delete chat.handleMouse;
    }
  };
}

export function registerTranscriptActivity(pi: ExtensionAPI, isEnabled: () => boolean): void {
  if (typeof pi.registerToolRenderer !== "function") return;
  const prototype = InteractiveMode.prototype as unknown as InteractiveTranscript;
  const originalToolDefinition = prototype.getRegisteredToolDefinition;
  const originalUIContext = prototype.createExtensionUIContext;
  const originalAddMessage = prototype.addMessageToChat;
  const originalRenderEntries = prototype.renderSessionEntries;
  if (typeof originalToolDefinition !== "function" || typeof originalUIContext !== "function") return;

  let theme: Theme | undefined;
  const toolEndTimes = new Map<string, number>();
  const promptTimes = new WeakMap<Component, number>();
  const views = new Map<Container, () => void>();
  const attach = (host: InteractiveTranscript) => {
    if (host.chatContainer instanceof Container && !views.has(host.chatContainer)) {
      views.set(host.chatContainer, attachActivityView(host, isEnabled, () => theme, toolEndTimes, promptTimes));
    }
  };
  const getToolDefinition: InteractiveTranscript["getRegisteredToolDefinition"] = function (this: InteractiveTranscript, name) {
    // On /reload, Pi rebuilds the transcript with the already-bound UI context.
    attach(this);
    return originalToolDefinition.call(this, name);
  };
  const createUIContext: InteractiveTranscript["createExtensionUIContext"] = function (this: InteractiveTranscript) {
    const context = originalUIContext.call(this);
    theme = context.theme;
    attach(this);
    return context;
  };
  const addMessage: InteractiveTranscript["addMessageToChat"] = function (this: InteractiveTranscript, message, options) {
    const previousLength = this.chatContainer.children.length;
    originalAddMessage.call(this, message, options);
    if (message.role === "user" && Number.isFinite(message.timestamp) && this.chatContainer.children.length > previousLength) {
      const prompt = this.chatContainer.children.at(-1);
      if (isPrompt(prompt)) promptTimes.set(prompt, message.timestamp);
    }
  };
  const renderEntries: InteractiveTranscript["renderSessionEntries"] = function (this: InteractiveTranscript, entries, options) {
    attach(this);
    if (this.chatContainer.children.length === 0 || entries[0]?.type === "compaction") {
      const branch = this.sessionManager.getBranch();
      const checkpoint = branch.findLastIndex((entry) => entry.type === "compaction");
      if (checkpoint >= 0) {
        if (entries[0]?.id === branch[checkpoint].id) {
          // Pi puts the latest compaction first in the context list used by resume and reload.
          entries = branch;
        } else {
          // Live compaction inserts its own summary after this call. Boundary compaction can have a second pass.
          const afterCheckpoint = branch.slice(checkpoint + 1);
          const lastEntryId = entries.at(-1)?.id;
          const lastRendered = afterCheckpoint.findIndex((entry) => entry.id === lastEntryId);
          entries = branch.slice(0, checkpoint).concat(afterCheckpoint.slice(0, lastRendered + 1));
        }
      }
    }
    return originalRenderEntries.call(this, entries, options);
  };
  prototype.getRegisteredToolDefinition = getToolDefinition;
  prototype.createExtensionUIContext = createUIContext;
  if (typeof originalAddMessage === "function") prototype.addMessageToChat = addMessage;
  if (typeof originalRenderEntries === "function") prototype.renderSessionEntries = renderEntries;
  pi.on("session_start", (_event, ctx) => {
    theme = ctx?.ui?.theme ?? theme;
    toolEndTimes.clear();
  });
  pi.on("tool_execution_end", ({ toolCallId, parentToolCallId }) => {
    if (!parentToolCallId) toolEndTimes.set(toolCallId, Date.now());
  });
  registerCleanup(() => {
    if (prototype.getRegisteredToolDefinition === getToolDefinition) {
      prototype.getRegisteredToolDefinition = originalToolDefinition;
    }
    if (prototype.createExtensionUIContext === createUIContext) {
      prototype.createExtensionUIContext = originalUIContext;
    }
    if (prototype.addMessageToChat === addMessage) {
      prototype.addMessageToChat = originalAddMessage;
    }
    if (prototype.renderSessionEntries === renderEntries) {
      prototype.renderSessionEntries = originalRenderEntries;
    }
    for (const dispose of views.values()) dispose();
    views.clear();
  });
}
