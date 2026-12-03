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
  type SessionEntry,
  type SessionManager,
  type Theme,
  type ThemeAppearance,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, MouseRegion, Spacer, parseColor, truncateToWidth, type Component, type MarkdownTheme, type TerminalColors } from "@earendil-works/pi-tui";
import { registerCleanup } from "./disposable.js";
import { shortenPath } from "./render-utils.js";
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
  renderSessionEntries(entries: SessionEntry[], options?: { updateFooter?: boolean; populateHistory?: boolean }): void;
}

interface ToolRowState {
  toolName: string;
  args: unknown;
  expanded: boolean;
  isPartial: boolean;
  executionStarted: boolean;
  result?: { isError?: boolean };
}

interface AssistantRowState {
  isStreaming: boolean;
  hasToolCalls: boolean;
  lastMessage?: { stopReason: string; content: { type: string; text?: string }[] };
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
    amber: "#875f00", teal: "#005f5f", plum: "#870087", slate: "#5f5f87",
  },
  dark: {
    violet: "#af87ff", blue: "#5fafff", green: "#5fd787", red: "#ff8787",
    amber: "#ffd75f", teal: "#5fd7d7", plum: "#df87df", slate: "#afafd7",
  },
  // Mid-tone colors stay legible when the terminal cannot report its background.
  fallback: {
    violet: "#875fd7", blue: "#005fff", green: "#00875f", red: "#d7005f",
    amber: "#af5f00", teal: "#008787", plum: "#af5faf", slate: "#767676",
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

function activitySummary(tools: ToolRowState[], paint: PaintActivity): string[] {
  const counts = new Map<string, number>();
  let pending = 0;
  let failed = 0;
  for (const tool of tools) {
    const action = actionLabel(tool);
    counts.set(action, (counts.get(action) ?? 0) + 1);
    if (tool.isPartial) pending++;
    if (tool.result?.isError) failed++;
  }
  const parts = [...counts].map(([action, count]) => {
    const plural = action === "search" ? "searches" : `${action}s`;
    return `${count} ${count === 1 ? action : plural}`;
  });
  if (pending) parts.push(paint(`${pending} active`, "blue"));
  if (failed) parts.push(paint(`${failed} failed`, "red"));
  return parts;
}

function singleLine(text: string): string {
  return stripVTControlCharacters(text).replace(/[\x00-\x1f\x7f]/g, " ").trim();
}

function toolLabel(tool: ToolRowState, paint: PaintActivity): string {
  const path = shortenPath(getTextField(tool.args, "path") ?? getTextField(tool.args, "file_path"));
  const action = actionLabel(tool);
  const isCommand = action === "command";
  const command = getTextField(tool.args, "command") ?? getTextField(tool.args, "script") ?? "…";
  const firstBreak = command.search(/[\r\n]/);
  const commandPreview = firstBreak === -1 ? command : `${command.slice(0, firstBreak)} …`;
  const pattern = getTextField(tool.args, "pattern") ?? getTextField(tool.args, "query");
  const name = paint(singleLine(isCommand ? "$" : tool.toolName), actionColors[action]);
  const target = singleLine(isCommand ? commandPreview : [pattern, path].filter(Boolean).join(" "));
  const status = tool.isPartial
    ? tool.executionStarted ? "running" : "pending"
    : tool.result?.isError ? "failed" : "done";
  return `${paint(status, statusColors[status])} · ${name}${target ? ` ${target}` : ""}`;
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
): () => void {
  const chat = host.chatContainer;
  const originalRender = chat.render;
  const originalMouse = chat.handleMouse;
  const renderDescriptor = Object.getOwnPropertyDescriptor(chat, "render");
  const mouseDescriptor = Object.getOwnPropertyDescriptor(chat, "handleMouse");
  const view = new Container();
  const items = new WeakMap<ToolExecutionComponent, Disclosure>();
  const groups = new WeakMap<ToolExecutionComponent, Disclosure>();
  const turns = new WeakMap<Component, Disclosure>();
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

  function groupTools(rows: readonly Component[], live = false): Component[] {
    const display: Component[] = [];
    const lastReply = live ? rows.findLastIndex((row) =>
      row instanceof AssistantMessageComponent && hasVisibleReply(row as unknown as AssistantRowState)) : -1;
    for (let i = 0; i < rows.length;) {
      const start = i;
      const anchor = leadsIntoTools(rows, i) ? rows[i + 1] : rows[i];
      if (!(anchor instanceof ToolExecutionComponent)) {
        display.push(rows[i++]);
        continue;
      }
      const batch: ToolRowState[] = [];
      for (; rows[i] instanceof ToolExecutionComponent || leadsIntoTools(rows, i); i++) {
        const row = rows[i];
        if (row instanceof ToolExecutionComponent) batch.push(toolState(row));
      }
      markLive(anchor, live, i > lastReply || batch.some((tool) => tool.isPartial));
      const open = isOpen(anchor);
      const details = open ? rows.slice(start, i).map((row) => {
        if (!(row instanceof ToolExecutionComponent)) return row;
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
        return item.update(` ${marker} ${toolLabel(state, paint)}`, [row], state.expanded);
      }) : [];
      let group = groups.get(anchor);
      if (!group) {
        group = new Disclosure(() => toggle(anchor));
        groups.set(anchor, group);
      }
      const previous = display.at(-1);
      if (previous instanceof AssistantMessageComponent) display.push(gapAfter(previous));
      const title = sectionTitle(open, "Tools", activitySummary(batch, paint), paint);
      display.push(group.update(title, details, open));
    }
    return display;
  }

  function groupTurn(prompt: Component, rows: Component[], currentRun: boolean): Component[] {
    const last = rows.findLast((row) => row instanceof AssistantMessageComponent || row instanceof ToolExecutionComponent);
    const final = last instanceof AssistantMessageComponent && isFinalReply(last) ? last : undefined;
    // Pi can mark a new run busy before its prompt is added to the chat.
    const live = currentRun && (runningPrompt === prompt || (!final && !settledPrompts.has(prompt)));
    if (live) {
      runningPrompt = prompt;
    } else if (runningPrompt === prompt) {
      runningPrompt = undefined;
      liveSelections = new WeakMap();
      settledPrompts.add(prompt);
      selections.set(prompt, false);
    }
    markLive(prompt, live);

    const finalIndex = !live && final ? rows.indexOf(final) : rows.length;
    const activity = rows.slice(0, finalIndex);
    const calls = activity.filter((row) => row instanceof ToolExecutionComponent);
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
    return view.render(width);
  };
  const handleMouse: Container["handleMouse"] = (event) =>
    showingActivity ? view.handleMouse(event) : originalMouse.call(chat, event);
  chat.render = render;
  chat.handleMouse = handleMouse;

  return () => {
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
  const originalRenderEntries = prototype.renderSessionEntries;
  if (typeof originalToolDefinition !== "function" || typeof originalUIContext !== "function") return;

  let theme: Theme | undefined;
  const views = new Map<Container, () => void>();
  const attach = (host: InteractiveTranscript) => {
    if (host.chatContainer instanceof Container && !views.has(host.chatContainer)) {
      views.set(host.chatContainer, attachActivityView(host, isEnabled, () => theme));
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
  if (typeof originalRenderEntries === "function") prototype.renderSessionEntries = renderEntries;
  pi.on("session_start", (_event, ctx) => { theme = ctx?.ui?.theme ?? theme; });
  registerCleanup(() => {
    if (prototype.getRegisteredToolDefinition === getToolDefinition) {
      prototype.getRegisteredToolDefinition = originalToolDefinition;
    }
    if (prototype.createExtensionUIContext === createUIContext) {
      prototype.createExtensionUIContext = originalUIContext;
    }
    if (prototype.renderSessionEntries === renderEntries) {
      prototype.renderSessionEntries = originalRenderEntries;
    }
    for (const dispose of views.values()) dispose();
    views.clear();
  });
}
