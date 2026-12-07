import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type TUI, type TuiMouseEvent, type TuiMouseEventResult, truncateToWidth } from "@earendil-works/pi-tui";
import { clip, shortModel } from "../text";
import type { Worker, WorkerStatus } from "../worker";

const KEY = "subagents";
const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const MAX_LINES = 12;

const ICONS: Record<Exclude<WorkerStatus, "running">, [color: "success" | "error" | "dim", icon: string]> = {
	idle: ["dim", "○"],
	stopped: ["dim", "○"],
	done: ["success", "✓"],
	error: ["error", "✗"],
};

/** The worker list above the editor. One instance per TUI session. */
export class Widget {
	private tui: TUI | undefined;
	private shown = false;
	private frame = 0;
	private timer: ReturnType<typeof setInterval> | undefined;
	/** Worker name per rendered line, for click hit-testing. */
	private lineOwners: (string | undefined)[] = [];

	constructor(
		private readonly ctx: ExtensionContext,
		private readonly workers: () => Worker[],
		private readonly onSelect: (name: string) => void,
		private readonly onTick: () => void,
	) {}

	refresh(): void {
		const workers = this.workers();
		if (!workers.some((worker) => worker.status === "running")) this.stopTimer();
		else
			this.timer ??= setInterval(() => {
				this.frame++;
				this.onTick();
				this.tui?.requestRender();
			}, 90);

		if (workers.length > 0 && !this.shown)
			this.ctx.ui.setWidget(KEY, (tui, theme) => {
				this.tui = tui;
				return {
					render: (width: number) => this.render(width, theme),
					handleMouse: (event: TuiMouseEvent) => this.handleMouse(event),
					invalidate: () => {},
				};
			});
		else if (workers.length === 0 && this.shown) this.ctx.ui.setWidget(KEY, undefined);
		else this.tui?.requestRender();
		this.shown = workers.length > 0;
	}

	dispose(): void {
		this.stopTimer();
		if (this.shown) this.ctx.ui.setWidget(KEY, undefined);
		this.shown = false;
	}

	private stopTimer(): void {
		clearInterval(this.timer);
		this.timer = undefined;
	}

	private handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.button !== "left" || (event.type !== "press" && event.type !== "click")) return undefined;
		const name = this.lineOwners[event.y];
		if (!name) return undefined;
		if (event.type === "click") this.onSelect(name);
		// Claiming the press is what makes Pi send the matching click.
		return { handled: true };
	}

	private render(width: number, theme: Theme): string[] {
		const workers = this.workers();
		const branch = theme.fg("dim", "├─");
		const rows = workers.flatMap((worker): [string, string][] => {
			const label = `${theme.bold(worker.name)} ${theme.fg("muted", `· ${shortModel(worker.info.modelLabel)}`)}`;
			if (worker.status === "running")
				return [
					[worker.name, `${branch} ${theme.fg("accent", SPINNER[this.frame % SPINNER.length] ?? "")} ${label}`],
					[worker.name, `${theme.fg("dim", "│   ⎿")} ${theme.fg("muted", worker.activity())}`],
				];
			const [color, icon] = ICONS[worker.status];
			const error = worker.error ? theme.fg("error", ` · ${clip(worker.error, 50)}`) : "";
			return [[worker.name, `${branch} ${theme.fg(color, icon)} ${label}${error}`]];
		});
		const shown = rows.length < MAX_LINES ? rows : rows.slice(0, MAX_LINES - 2);
		const running = workers.some((worker) => worker.status === "running");
		const hint = this.tui?.mode === "fullscreen" ? theme.fg("dim", " · click to inspect") : "";
		this.lineOwners = [undefined, ...shown.map(([name]) => name)];
		return [
			`${theme.fg(running ? "accent" : "dim", "●")} ${theme.fg("accent", theme.bold("Subagents"))}${hint}`,
			...shown.map(([, line]) => line),
			...(shown.length < rows.length ? [theme.fg("dim", `└─ ... +${rows.length - shown.length} more`)] : []),
		].map((line) => truncateToWidth(line, width));
	}
}
