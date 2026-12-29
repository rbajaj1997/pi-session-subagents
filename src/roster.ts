import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DeliverReport } from "./report";
import { closeWorkerSession, createWorkerSession, resolveCwd } from "./session";
import { errorText } from "./text";
import { isSubagentTool } from "./tools";
import { HIDDEN_THINKING_LABEL_EVENT, openInspector } from "./ui/conversation-viewer";
import { type ProgramStatusSync, programStatus } from "./ui/program-status";
import { Widget } from "./ui/widget";
import { Worker } from "./worker";

export interface SpawnOptions {
	name?: string;
	task?: string;
	model?: string;
	cwd?: string;
	tools?: string[];
	thinking?: ThinkingLevel;
	timeoutMs?: number;
}

export type MessageMode = "steer" | "start" | "handled";

/** UI bound to one session_start. Absent before it and after shutdown. */
interface View {
	ctx: ExtensionContext;
	widget: Widget | undefined;
	status: ProgramStatusSync;
}

/** The session's workers, keyed by unique name. */
export class Roster {
	private readonly workers = new Map<string, Worker>();
	private view: View | undefined;
	private disposed = false;
	/** The main UI's hidden-thinking label, as last announced by another extension. */
	private hiddenThinkingLabel: string | undefined;

	constructor(
		private readonly pi: ExtensionAPI,
		private readonly deliverReport: DeliverReport,
		private readonly createSession = createWorkerSession,
	) {
		pi.events.on(HIDDEN_THINKING_LABEL_EVENT, (label) => {
			this.hiddenThinkingLabel = typeof label === "string" ? label : undefined;
		});
	}

	attach(ctx: ExtensionContext, resume = false): void {
		this.detach();
		const status = programStatus(ctx, resume);
		const widget =
			ctx.mode === "tui"
				? new Widget(
						ctx,
						() => this.list(),
						(name) =>
							this.inspect(ctx, name).catch((error: unknown) =>
								ctx.ui.notify(`Could not open ${name}: ${errorText(error)}`, "error"),
							),
						() => status.sync(this.list()),
					)
				: undefined;
		this.view = { ctx, widget, status };
		this.changed();
	}

	list(): Worker[] {
		return [...this.workers.values()].sort((a, b) => a.createdAt - b.createdAt);
	}

	inspect(ctx: ExtensionContext, name: string | undefined): Promise<void> {
		return openInspector(ctx, this.list(), name, this.hiddenThinkingLabel);
	}

	find(name: string): Worker {
		const key = normalize(name);
		const worker = this.workers.get(name) ?? this.list().find((candidate) => normalize(candidate.name) === key);
		if (!worker) throw new Error(`Unknown subagent: ${name}`);
		return worker;
	}

	async spawn(options: SpawnOptions, ctx: ExtensionContext, signal: AbortSignal | undefined): Promise<Worker> {
		if (this.disposed) throw new Error("Cannot create a worker after session shutdown.");
		const cwd = resolveCwd(ctx.cwd, options.cwd);
		const tools = pickTools(this.pi.getActiveTools(), options.tools);
		const { session, modelLabel, warnings } = await this.createSession(ctx, {
			cwd,
			model: options.model,
			thinking: options.thinking ?? this.pi.getThinkingLevel(),
			tools,
			onExtensionError: (warning) => {
				if (this.view?.ctx.hasUI) this.view.ctx.ui.notify(warning, "warning");
			},
		});
		if (this.disposed || signal?.aborted) {
			await closeWorkerSession(session);
			throw new Error(
				this.disposed ? "Worker creation was interrupted by session shutdown." : "Worker creation was cancelled.",
			);
		}
		const info = { modelLabel, cwd, requestedTools: tools, warnings };
		const worker = new Worker(this.uniqueName(options.name), session, info, (ended) => {
			this.changed();
			this.deliverReport(ended, this.view?.ctx);
		});
		this.workers.set(worker.name, worker);
		const task = options.task?.trim();
		if (task) worker.start(task, options.timeoutMs);
		this.changed();
		return worker;
	}

	async message(
		name: string,
		text: string,
		timeoutMs: number | undefined,
	): Promise<{ worker: Worker; mode: MessageMode }> {
		const worker = this.find(name);
		if (worker.status === "running") return { worker, mode: await worker.steer(text) };
		worker.start(text, timeoutMs);
		this.changed();
		return { worker, mode: "start" };
	}

	async stop(name: string): Promise<Worker> {
		const worker = this.find(name);
		await this.remove(worker);
		return worker;
	}

	async stopAll(): Promise<void> {
		await Promise.all(this.list().map((worker) => this.remove(worker)));
	}

	/** Resolves with the names still running when the timeout fires, or [] when all finished. */
	async waitFor(
		names: string[] | undefined,
		timeoutMs: number | undefined,
		signal: AbortSignal | undefined,
		onWaiting: (waitingNames: string[]) => void,
	): Promise<string[]> {
		const targets = names?.length
			? names.map((name) => this.find(name))
			: this.list().filter((worker) => worker.status === "running");
		const deadline = timeoutMs ? AbortSignal.timeout(timeoutMs) : new AbortController().signal;
		const stop = AbortSignal.any(signal ? [signal, deadline] : [deadline]);
		const stopped = new Promise((resolve) => stop.addEventListener("abort", resolve, { once: true }));
		while (true) {
			if (signal?.aborted) throw new Error("Aborted");
			const running = targets.filter((worker) => worker.status === "running");
			if (running.length === 0 || deadline.aborted) return running.map((worker) => worker.name);
			onWaiting(running.map((worker) => worker.name));
			await Promise.race([stopped, ...running.map((worker) => worker.settled())]);
		}
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.detach();
		await Promise.allSettled(this.list().map((worker) => this.remove(worker)));
	}

	private detach(): void {
		this.view?.widget?.dispose();
		this.view?.status.dispose();
		this.view = undefined;
	}

	private remove(worker: Worker): Promise<void> {
		if (this.workers.get(worker.name) === worker) this.workers.delete(worker.name);
		const closing = worker.close();
		this.changed();
		return closing;
	}

	private changed(): void {
		this.view?.widget?.refresh();
		this.view?.status.sync(this.list());
	}

	/** Lowercase, `[a-z0-9-]`, at most 32 chars: a valid OSC 7501 id segment. */
	private uniqueName(preferred: string | undefined): string {
		const base =
			normalize(preferred ?? "", "-")
				.slice(0, 28)
				.replace(/-+$/, "") || "worker";
		let name = base;
		for (let count = 2; this.workers.has(name); count++) name = `${base}-${count}`;
		return name;
	}
}

const normalize = (text: string, separator = ""): string =>
	text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, separator)
		.replace(/^-+|-+$/g, "");

function pickTools(parentTools: string[], requested: string[] | undefined): string[] {
	const available = parentTools.filter((name) => !isSubagentTool(name));
	if (!requested) return available;
	const unavailable = requested.filter((name) => !available.includes(name));
	if (unavailable.length > 0)
		throw new Error(
			`Tools not active in the parent session: ${unavailable.join(", ")}. Available: ${available.join(", ") || "(none)"}.`,
		);
	return [...new Set(requested)];
}
