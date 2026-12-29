import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import {
	AssistantMessageComponent,
	BranchSummaryMessageComponent,
	CompactionSummaryMessageComponent,
	CustomMessageComponent,
	type ExtensionContext,
	getMarkdownTheme,
	type KeybindingsManager,
	sessionEntryToContextMessages,
	type Theme,
	ToolExecutionComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	type KeyId,
	matchesKey,
	type OverlayHandle,
	Text,
	TruncatedText,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { clip, oneLine, shortModel, textOf } from "../text";
import type { Worker } from "../worker";
import { dismissOnOutsideClick } from "./outside-click";

/** Frame rows above and the column left of the scrolled content, for mouse coordinates. */
const TOP = 4;
const LEFT = 2;
const BOTTOM = 3;

type Expandable = Component & { setExpanded(expanded: boolean): void };
type ToolView = {
	component: ToolExecutionComponent;
	result?: AssistantMessage | ToolResultMessage;
	durationMs?: number;
};

/**
 * Pi has no getter for the label set by `ctx.ui.setHiddenThinkingLabel`, so an extension that sets it also emits
 * the same value (`string | undefined`, undefined restores Pi's default) on this `pi.events` channel.
 */
export const HIDDEN_THINKING_LABEL_EVENT = "ui:hidden-thinking-label";

export async function openInspector(
	ctx: ExtensionContext,
	workers: Worker[],
	name: string | undefined,
	hiddenThinkingLabel: string | undefined,
): Promise<void> {
	if (ctx.mode !== "tui") {
		if (ctx.hasUI)
			ctx.ui.notify(
				'The subagent inspector needs the interactive TUI. Use manage_subagents with action "inspect" instead.',
				"warning",
			);
		return;
	}
	const wanted = name?.trim();
	if (wanted && !workers.some((candidate) => candidate.name === wanted))
		return ctx.ui.notify(`Unknown subagent: ${wanted}`, "error");
	if (!wanted && workers.length === 0) return ctx.ui.notify("No subagents", "info");
	const labels = workers.map(
		(candidate) => `${candidate.name} [${candidate.status}] — ${clip(candidate.task || "(idle)", 70)}`,
	);
	const choice = wanted ? undefined : await ctx.ui.select("Inspect Subagent", labels);
	const selectedWorker = wanted
		? workers.find((candidate) => candidate.name === wanted)
		: workers[labels.indexOf(choice ?? "")];
	if (!selectedWorker) return;

	let viewer: ConversationViewer | undefined;
	await ctx.ui.custom<void>(
		(tui, theme, keybindings, done) => {
			viewer = new ConversationViewer(tui, selectedWorker, theme, keybindings, hiddenThinkingLabel, () => done());
			return viewer;
		},
		{
			overlay: true,
			overlayOptions: { anchor: "center", width: "90%", margin: 1 },
			onHandle: (handle) => viewer?.attachOverlay(handle),
		},
	);
}

class ConversationViewer implements Component {
	private readonly history = new Container();
	private readonly rows = new Map<string, Component>();
	private readonly tools = new Map<string, ToolView>();
	private readonly expandables = new Set<Expandable>();
	private readonly assistants = new Set<AssistantMessageComponent>();
	private readonly unsubscribe: () => void;
	private removeOutsideClick: () => void = () => {};
	private leafId: string | null | undefined;
	private cost = { entries: -1, total: 0 };
	private streaming: AssistantMessageComponent | undefined;
	private scroll = 0;
	private follow = true;
	private contentHeight = 0;
	private historyHeight = 0;
	private viewportHeight = 1;
	private contentWidth = 0;
	private expanded = false;
	private hideThinking: boolean;

	constructor(
		private readonly tui: TUI,
		private readonly worker: Worker,
		private readonly theme: Theme,
		private readonly keybindings: KeybindingsManager,
		private readonly hiddenThinkingLabel: string | undefined,
		private readonly done: () => void,
	) {
		const session = worker.session;
		this.hideThinking = session.settingsManager.getHideThinkingBlock();
		const partial = session.state.streamingMessage;
		if (partial?.role === "assistant") this.updateStreaming(partial);
		this.unsubscribe = session.subscribe((event) => {
			switch (event.type) {
				case "message_update":
					if (event.message.role === "assistant") this.updateStreaming(event.message);
					break;
				case "message_end":
					if (event.message.role === "assistant") this.streaming = undefined;
					break;
				case "tool_execution_start":
					this.tool(event.toolName, event.toolCallId, event.args).component.markExecutionStarted();
					break;
				case "tool_execution_update":
					this.tool(event.toolName, event.toolCallId, event.args).component.updateResult(
						{ ...event.partialResult, isError: false },
						true,
					);
					break;
				case "tool_execution_end": {
					const tool = this.tool(event.toolName, event.toolCallId, {});
					tool.durationMs = event.durationMs;
					tool.component.updateResult({ ...event.result, isError: event.isError, durationMs: event.durationMs });
					break;
				}
				default:
					return;
			}
			this.tui.requestRender();
		});
	}

	attachOverlay(handle: OverlayHandle): void {
		this.removeOutsideClick = dismissOnOutsideClick(this.tui, handle, this.done);
	}

	handleInput(data: string): void {
		const key = (...names: KeyId[]): boolean => names.some((name) => matchesKey(data, name));
		if (key("escape", "q")) {
			this.done();
			return;
		}
		if (key("t")) {
			this.expanded = !this.expanded;
			for (const row of this.expandables) row.setExpanded(this.expanded);
		} else if (this.keybindings.matches(data, "app.thinking.toggle")) {
			this.hideThinking = !this.hideThinking;
			for (const row of this.assistants) row.setHideThinkingBlock(this.hideThinking);
			this.streaming?.setHideThinkingBlock(this.hideThinking);
		} else if (key("up", "k")) this.scrollBy(-1);
		else if (key("down", "j")) this.scrollBy(1);
		else if (key("pageUp")) this.scrollBy(-this.viewportHeight);
		else if (key("pageDown")) this.scrollBy(this.viewportHeight);
		else if (key("home")) this.scrollBy(-Infinity);
		else if (key("end")) this.follow = true;
		else return;
		this.tui.requestRender();
	}

	/** Wheel scrolls. Clicks inside the viewport go to Pi's native components, such as tool cards. */
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel") {
			this.scrollBy(event.wheelDelta ?? 0);
		} else {
			if (event.y < TOP || event.y >= TOP + this.viewportHeight) return undefined;
			const x = event.x - LEFT;
			const y = event.y - TOP + this.scroll;
			const width = this.contentWidth;
			const handled =
				y < this.historyHeight
					? this.history.handleMouse({ ...event, x, y, width, height: this.historyHeight })
					: this.streaming?.handleMouse({
							...event,
							x,
							y: y - this.historyHeight,
							width,
							height: this.contentHeight - this.historyHeight,
						});
			if (!handled) return undefined;
		}
		this.tui.requestRender();
		return { handled: true };
	}

	render(width: number): string[] {
		if (width < 20) return new TruncatedText("Widen terminal. Esc closes.", 0, 0).render(width);
		this.syncHistory();
		const inner = width - 2 * LEFT;
		const height = Math.max(1, this.tui.terminal.rows - 2);
		this.contentWidth = inner;
		this.viewportHeight = Math.max(0, height - TOP - BOTTOM);
		const historyLines = this.history.render(inner);
		this.historyHeight = historyLines.length;
		const content = [...historyLines, ...(this.streaming?.render(inner) ?? [])];
		if (content.length === 0) content.push(...new Text("(waiting for transcript...)", 0, 0).render(inner));
		this.contentHeight = content.length;
		this.scroll = this.follow ? this.maxScroll() : Math.min(this.scroll, this.maxScroll());

		const { worker } = this;
		const theme = this.theme;
		const border = (text: string): string => theme.fg("borderAccent", text);
		const rule = (left: string, right: string): string => border(`${left}${"─".repeat(width - 2)}${right}`);
		const row = (line: string): string => `${border("│")} ${truncateToWidth(line, inner, "…", true)} ${border("│")}`;
		return [
			rule("╭", "╮"),
			row(theme.bold(worker.name) + theme.fg("muted", ` · ${this.headerStats()}`)),
			row(theme.fg("muted", `Task: ${oneLine(worker.task || "(idle)")}`)),
			rule("├", "┤"),
			...Array.from({ length: this.viewportHeight }, (_, i) => row(content[this.scroll + i] ?? "")),
			rule("├", "┤"),
			row(theme.fg("dim", `Esc close · ↑↓/PgUp/PgDn scroll · t tools · ${this.follow ? "live" : "End follows"}`)),
			rule("╰", "╯"),
		].slice(0, height);
	}

	invalidate(): void {
		this.history.invalidate();
		this.streaming?.invalidate();
	}

	dispose(): void {
		this.removeOutsideClick();
		this.unsubscribe();
	}

	private headerStats(): string {
		const run = this.worker.stats();
		const minutes = Math.floor(run.durationMs / 60_000);
		const session = this.worker.session;
		// Pi totals cost across all entries, including other branches, so only recompute when entries change.
		const entries = session.sessionManager.getEntryCount();
		if (this.cost.entries !== entries) this.cost = { entries, total: session.getSessionStats().cost };
		return [
			shortModel(this.worker.info.modelLabel),
			this.worker.status,
			`${run.toolUses} tools`,
			formatTokens(run.tokens),
			minutes > 0 ? `${minutes}m` : "<1m",
			`~$${this.cost.total.toFixed(3)} total`,
		].join(" · ");
	}

	private maxScroll(): number {
		return Math.max(0, this.contentHeight - this.viewportHeight);
	}

	private scrollBy(delta: number): void {
		this.scroll = Math.max(0, Math.min(this.maxScroll(), this.scroll + delta));
		this.follow = delta > 0 && this.scroll === this.maxScroll();
	}

	private updateStreaming(message: AssistantMessage): void {
		this.streaming ??= new AssistantMessageComponent(
			undefined,
			this.hideThinking,
			getMarkdownTheme(),
			this.hiddenThinkingLabel,
			0,
			this.worker.session.extensionRunner.getMarkdownTransformers(),
		);
		this.streaming.updateContent(message, true);
	}

	private tool(name: string, id: string, args: unknown): ToolView {
		const existing = this.tools.get(id);
		if (existing) return existing;
		const session = this.worker.session;
		const renderers = session.extensionRunner.resolveToolRenderers(name, () => session.getToolDefinition(name));
		const component = new ToolExecutionComponent(
			name,
			id,
			args,
			{ showImages: false, outputPad: 0 },
			renderers,
			this.tui,
			this.worker.info.cwd,
		);
		component.setArgsComplete();
		component.setExpanded(this.expanded);
		if (session.state.pendingToolCalls.has(id)) component.markExecutionStarted();
		this.expandables.add(component);
		const tool = { component };
		this.tools.set(id, tool);
		return tool;
	}

	/** Rebuilds the history container from the session branch, reusing components by entry. */
	private syncHistory(): void {
		const manager = this.worker.session.sessionManager;
		const leafId = manager.getLeafId();
		if (leafId === this.leafId) return;
		this.leafId = leafId;
		this.history.clear();
		for (const entry of manager.getBranch()) {
			for (const [index, message] of sessionEntryToContextMessages(entry).entries()) {
				if (message.role === "toolResult") {
					this.settleTool(message.toolName, message.toolCallId, message);
					continue;
				}
				const key = `${entry.id}:${index}`;
				const row = this.rows.get(key) ?? this.createRow(message, entry.id, entry.timestamp);
				if (!row) continue;
				this.rows.set(key, row);
				this.history.addChild(row);
				if (message.role === "assistant") this.addToolCalls(message);
			}
		}
	}

	private addToolCalls(message: AssistantMessage): void {
		const failed = message.stopReason === "error" || message.stopReason === "aborted";
		for (const part of message.content) {
			if (part.type !== "toolCall") continue;
			this.history.addChild(this.tool(part.name, part.id, part.arguments).component);
			if (failed) this.settleTool(part.name, part.id, message);
		}
	}

	/** Shows a tool's final result once, from its result message or from the assistant turn that failed. */
	private settleTool(name: string, id: string, source: AssistantMessage | ToolResultMessage): void {
		const tool = this.tool(name, id, {});
		if (tool.result) return;
		tool.result = source;
		if (source.role === "toolResult") {
			tool.component.markExecutionStarted();
			tool.component.updateResult({ ...source, durationMs: tool.durationMs });
		} else {
			const text = source.errorMessage || source.stopReason;
			tool.component.updateResult({ content: [{ type: "text", text }], isError: true });
		}
	}

	private createRow(message: AgentMessage, id: string, timestamp: string): Component | undefined {
		const runner = this.worker.session.extensionRunner;
		const theme = getMarkdownTheme();
		const transformers = runner.getMarkdownTransformers();
		const markdown = [theme, 0, transformers, id, timestamp] as const;
		const expandable = (row: Expandable): Expandable => {
			row.setExpanded(this.expanded);
			this.expandables.add(row);
			return row;
		};
		switch (message.role) {
			case "assistant": {
				const row = new AssistantMessageComponent(
					message,
					this.hideThinking,
					theme,
					this.hiddenThinkingLabel,
					0,
					transformers,
					id,
					timestamp,
				);
				this.assistants.add(row);
				return row;
			}
			case "user":
				return new UserMessageComponent(textOf(message.content), ...markdown);
			case "custom":
				return message.display
					? expandable(
							new CustomMessageComponent(message, runner.getMessageRenderer(message.customType), ...markdown),
						)
					: undefined;
			case "compactionSummary":
				return expandable(new CompactionSummaryMessageComponent(message, ...markdown));
			case "branchSummary":
				return expandable(new BranchSummaryMessageComponent(message, ...markdown));
			default:
				return undefined;
		}
	}
}

function formatTokens(count: number): string {
	if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M tok`;
	if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k tok`;
	return `${count} tok`;
}
