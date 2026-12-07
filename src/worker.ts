import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { closeWorkerSession } from "./session";
import { errorText, formatDuration, summarizeArgs, textOf } from "./text";

export type WorkerStatus = "idle" | "running" | "done" | "error" | "stopped";

export interface WorkerInfo {
	modelLabel: string;
	cwd: string;
	requestedTools: string[];
	warnings: string[];
}

export interface RunStats {
	turns: number;
	toolUses: number;
	tokens: number;
	durationMs: number;
	outcome: string;
}

interface Run {
	readonly id: number;
	readonly task: string;
	readonly startedAt: number;
	readonly leafBefore: string | null;
	readonly abort: AbortController;
	/** Steers still being queued. The run cannot end until they land. */
	readonly steers: Set<Promise<unknown>>;
	end?: { at: number; error: string };
}

let lastRunId = 0;

export class Worker {
	readonly createdAt = Date.now();
	private run: Run | undefined;
	private done: Promise<void> = Promise.resolve();
	private closing: Promise<void> | undefined;

	constructor(
		readonly name: string,
		readonly session: AgentSession,
		readonly info: WorkerInfo,
		private readonly onRunEnd: (worker: Worker) => void,
	) {}

	get status(): WorkerStatus {
		if (this.closing) return "stopped";
		if (!this.run) return "idle";
		if (!this.run.end) return "running";
		return this.run.end.error ? "error" : "done";
	}

	get task(): string {
		return this.run?.task ?? "";
	}

	get runId(): number {
		return this.run?.id ?? 0;
	}

	get error(): string {
		return this.run?.end?.error ?? "";
	}

	settled(): Promise<void> {
		return this.done;
	}

	stats(): RunStats {
		const run = this.run;
		const messages = run ? this.runMessages(run) : [];
		return {
			turns: messages.length,
			toolUses: messages.flatMap((message) => message.content.filter((part) => part.type === "toolCall")).length,
			tokens: messages.reduce((sum, message) => sum + message.usage.totalTokens, 0),
			durationMs: run ? (run.end?.at ?? Date.now()) - run.startedAt : 0,
			outcome: messages.map((message) => textOf(message.content)).findLast(Boolean) ?? "",
		};
	}

	/** One line describing what the worker is doing now, or how it ended. */
	activity(): string {
		if (this.status !== "running") return this.error || lastLine(this.stats().outcome);
		const calls = this.pendingToolCalls().map((call) => `${call.name} ${summarizeArgs(call.arguments)}`.trim());
		const streaming = this.session.state.streamingMessage;
		return (
			calls.join(", ") || (streaming?.role === "assistant" ? lastLine(textOf(streaming.content)) : "") || "thinking…"
		);
	}

	/** Pending calls to tools the worker has. A model can call a name Pi then rejects. */
	pendingToolNames(): string[] {
		if (this.status !== "running") return [];
		const known = new Set([...this.session.getActiveToolNames(), ...this.session.getCallableToolNames()]);
		return this.pendingToolCalls()
			.map((call) => call.name)
			.filter((name) => known.has(name));
	}

	missingTools(): string[] {
		const enabled = this.session.getActiveToolNames();
		return this.info.requestedTools.filter((name) => !enabled.includes(name));
	}

	start(task: string, timeoutMs?: number): void {
		if (this.closing) throw new Error(`${this.name} has been stopped.`);
		const run: Run = {
			id: ++lastRunId,
			task,
			startedAt: Date.now(),
			leafBefore: this.session.sessionManager.getLeafId(),
			abort: new AbortController(),
			steers: new Set(),
		};
		this.run = run;
		this.done = this.execute(run, timeoutMs);
	}

	async steer(text: string): Promise<"steer" | "handled"> {
		const run = this.run;
		if (!run || run.end) throw new Error(`${this.name} is not running.`);
		const queued = this.session.steer(text);
		run.steers.add(queued);
		try {
			return (await queued) === "handled" ? "handled" : "steer";
		} finally {
			run.steers.delete(queued);
		}
	}

	close(): Promise<void> {
		this.closing ??= (async () => {
			if (this.run && !this.run.end) this.cancel(this.run, new Error("Stopped."));
			await this.done;
			await closeWorkerSession(this.session);
		})();
		return this.closing;
	}

	private async execute(run: Run, timeoutMs: number | undefined): Promise<void> {
		const timer = timeoutMs
			? setTimeout(() => this.cancel(run, new Error(timeoutMessage(timeoutMs))), timeoutMs)
			: undefined;
		let failure: unknown;
		try {
			await this.session.prompt(run.task, {
				// Pi only reports the start through this hook, so an abort that raced it must be repeated.
				preflightResult: (disposition) => {
					if (disposition === "started" && run.abort.signal.aborted) void this.session.abort();
				},
			});
			await this.drainLateSteers(run);
		} catch (error) {
			failure = error;
		}
		clearTimeout(timer);
		if (run.abort.signal.aborted) {
			this.session.clearQueue();
			failure = run.abort.signal.reason;
		}
		run.end = {
			at: Date.now(),
			error: failure === undefined ? lastTurnError(this.runMessages(run)) : errorText(failure),
		};
		if (!this.closing) this.onRunEnd(this);
	}

	/** A steer queued after the last turn's queue check waits for a turn that never comes, so start one. */
	private async drainLateSteers(run: Run): Promise<void> {
		while (!run.abort.signal.aborted) {
			if (run.steers.size > 0) {
				await Promise.allSettled(run.steers);
				continue;
			}
			if (this.session.pendingMessageCount === 0) return;
			await this.session.sendCustomMessage(
				{ customType: "subagent-late-steer", content: LATE_STEER_MESSAGE, display: false },
				{ triggerTurn: true },
			);
		}
	}

	private cancel(run: Run, reason: Error): void {
		if (run.abort.signal.aborted) return;
		run.abort.abort(reason);
		void this.session.abort();
	}

	private pendingToolCalls(): { name: string; arguments: unknown }[] {
		const { messages, pendingToolCalls } = this.session.state;
		const last = messages.findLast((message): message is AssistantMessage => message.role === "assistant");
		return (last?.content ?? []).flatMap((part) =>
			part.type === "toolCall" && pendingToolCalls.has(part.id) ? [part] : [],
		);
	}

	private runMessages(run: Run): AssistantMessage[] {
		const branch = this.session.sessionManager.getBranch();
		const start = branch.findIndex((entry) => entry.id === run.leafBefore) + 1;
		return branch
			.slice(start)
			.flatMap((entry) => (entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : []));
	}
}

const LATE_STEER_MESSAGE = "The parent sent another instruction as you finished.";

const timeoutMessage = (ms: number): string =>
	`Timed out after ${formatDuration(ms)}. Its conversation is intact; send a follow-up with manage_subagents (action: "message") to continue.`;

const lastLine = (text: string): string =>
	text
		.split("\n")
		.map((line) => line.trim())
		.findLast(Boolean) ?? "";

function lastTurnError(messages: AssistantMessage[]): string {
	const last = messages.at(-1);
	if (last?.stopReason === "error") return last.errorMessage || "Model request failed.";
	if (last?.stopReason === "aborted") return last.errorMessage || "Run was aborted.";
	return "";
}
