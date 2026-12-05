import { createHash } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type ProgramStatus, replaceControlCharacters, type Terminal } from "@earendil-works/pi-tui";
import type { Worker } from "../worker";

const CHILD_APP = "pi-subagents";
const ROOT_APP = "pi";
const CHILD_NAMESPACE = "subagents";
const MAX_CHILD_RECORDS = 60;
const MAX_SEGMENT_BYTES = 32;
const MAX_TITLE_BYTES = 192;
const MAX_MSG_BYTES = 2048;
const DEFAULT_HANDOFF_MS = 1000;
const SEGMENT_PATTERN = /^[A-Za-z0-9_.+-]{1,32}$/;

const HOOK = Symbol.for("pi-session-subagents.program-status");
const PROBE_WIDGET_KEY = "subagents-program-status-probe";

interface TerminalHook {
	owner?: SubagentProgramStatus;
	originalSetProgramStatus: Terminal["setProgramStatus"];
	originalSetProgress: Terminal["setProgress"];
	originalStart?: Terminal["start"];
	originalStop?: Terminal["stop"];
	wrappedSetProgramStatus: Terminal["setProgramStatus"];
	wrappedSetProgress: Terminal["setProgress"];
	wrappedStart?: Terminal["start"];
	wrappedStop?: Terminal["stop"];
}

type HookableTerminal = Terminal & { [HOOK]?: TerminalHook };

export interface ProgramStatusOptions {
	env?: NodeJS.ProcessEnv;
	isTTY?: () => boolean;
	handoffMs?: number;
}

function truncateUtf8(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	let bytes = 0;
	let end = 0;
	for (const char of text) {
		const size = Buffer.byteLength(char, "utf8");
		if (bytes + size > maxBytes) break;
		bytes += size;
		end += char.length;
	}
	return text.slice(0, end);
}

function encodeOscText(text: string, maxBytes: number): string {
	const cleaned = truncateUtf8(replaceControlCharacters(text).trim(), maxBytes);
	return cleaned ? Buffer.from(cleaned, "utf8").toString("base64") : "";
}

function statusKey(status: ProgramStatus): string {
	return `${status.state}\0${status.app ?? ""}\0${status.kind ?? ""}\0${status.message ?? ""}`;
}

function hashedChildRecordId(name: string, salt = ""): string {
	const sanitized = name.replace(/[^A-Za-z0-9_.+-]+/g, "-").replace(/^-+|-+$/g, "") || "worker";
	const hash = createHash("sha256").update(`${name}${salt}`, "utf8").digest("hex").slice(0, 8);
	const prefix = sanitized.slice(0, MAX_SEGMENT_BYTES - hash.length - 1).replace(/-+$/g, "") || "w";
	return `${CHILD_NAMESPACE}/${prefix}-${hash}`;
}

/** Build a valid OSC 7501 child record id under `subagents/`. */
export function childRecordId(name: string): string {
	if (SEGMENT_PATTERN.test(name)) return `${CHILD_NAMESPACE}/${name}`;
	return hashedChildRecordId(name);
}

/** Allocate a unique child record id, disambiguating if a hashed long name matches another worker's short name. */
export function allocateChildRecordId(name: string, used: ReadonlySet<string>): string {
	let candidate = childRecordId(name);
	let attempt = 1;
	while (used.has(candidate)) {
		candidate = hashedChildRecordId(name, `\0${attempt++}`);
	}
	return candidate;
}

export function formatChildWorking(id: string, title: string, message: string): string {
	const pairs = ["state=working", `id=${id}`, `app=${CHILD_APP}`];
	const encodedTitle = encodeOscText(title, MAX_TITLE_BYTES);
	if (encodedTitle) pairs.push(`title=${encodedTitle}`);
	const encodedMsg = encodeOscText(message, MAX_MSG_BYTES);
	if (encodedMsg) pairs.push(`msg=${encodedMsg}`);
	return `\x1b]7501;${pairs.join(":")}\x1b\\`;
}

export function formatChildClear(id: string): string {
	return `\x1b]7501;state=clear:id=${id}\x1b\\`;
}

/**
 * Reports running subagents as OSC 7501 child records and keeps Pi's root program status
 * (and terminal progress, when enabled by Pi) in `working` while any subagent runs.
 */
export class SubagentProgramStatus {
	private readonly env: NodeJS.ProcessEnv;
	private readonly isTTY: () => boolean;
	private readonly handoffMs: number;
	private ctx: ExtensionContext | undefined;
	private terminal: HookableTerminal | undefined;
	private hook: TerminalHook | undefined;
	private lastRunning: readonly Worker[] = [];
	private hasRunning = false;
	private handoffTimer: ReturnType<typeof setTimeout> | undefined;
	private terminalStopped = false;
	private rootCleared = false;
	private piStatus: ProgramStatus | undefined;
	private lastSessionName: string | undefined;
	private rootHeld = false;
	private lastRootKey: string | undefined;
	private piProgress: boolean | undefined;
	private terminalProgressActive: boolean | undefined;
	private readonly runningWorkerIds = new Map<Worker, string>();
	private readonly emittedChildren = new Map<string, string>();

	constructor(options: ProgramStatusOptions = {}) {
		this.env = options.env ?? process.env;
		this.isTTY = options.isTTY ?? (() => Boolean(process.stdout.isTTY));
		this.handoffMs = options.handoffMs ?? DEFAULT_HANDOFF_MS;
	}

	attach(ctx: ExtensionContext): void {
		if (this.ctx && this.ctx !== ctx) this.dispose();
		this.ctx = ctx;
		if (ctx.mode === "tui" && typeof ctx.ui?.setWidget === "function" && !this.terminal) {
			ctx.ui.setWidget(PROBE_WIDGET_KEY, (tui) => {
				this.attachTerminal(tui.terminal);
				return { render: () => [], invalidate: () => {} };
			});
			ctx.ui.setWidget(PROBE_WIDGET_KEY, undefined);
		}
	}

	attachTerminal(terminal: Terminal | undefined): void {
		if (!terminal) return;
		const candidate = terminal as HookableTerminal;
		if (this.terminal === candidate) return;
		this.detachTerminal();
		this.terminal = candidate;

		if (typeof candidate.setProgramStatus === "function" && typeof candidate.setProgress === "function") {
			let hook = candidate[HOOK];
			if (!hook) {
				const originalSetProgramStatus = candidate.setProgramStatus;
				const originalSetProgress = candidate.setProgress;
				const originalStart = typeof candidate.start === "function" ? candidate.start : undefined;
				const originalStop = typeof candidate.stop === "function" ? candidate.stop : undefined;
				const installed: TerminalHook = {
					originalSetProgramStatus,
					originalSetProgress,
					originalStart,
					originalStop,
					wrappedSetProgramStatus: (status) => {
						if (installed.owner) installed.owner.onPiProgramStatus(status);
						else originalSetProgramStatus.call(candidate, status);
					},
					wrappedSetProgress: (active) => {
						if (installed.owner) installed.owner.onPiProgress(active);
						else originalSetProgress.call(candidate, active);
					},
				};
				if (originalStart) {
					installed.wrappedStart = (onInput, onResize) => {
						originalStart.call(candidate, onInput, onResize);
						installed.owner?.onTerminalStart();
					};
					candidate.start = installed.wrappedStart;
				}
				if (originalStop) {
					installed.wrappedStop = () => {
						installed.owner?.onBeforeTerminalStop();
						originalStop.call(candidate);
						installed.owner?.onAfterTerminalStop();
					};
					candidate.stop = installed.wrappedStop;
				}
				candidate[HOOK] = installed;
				candidate.setProgramStatus = installed.wrappedSetProgramStatus;
				candidate.setProgress = installed.wrappedSetProgress;
				hook = installed;
			}
			hook.owner = this;
			this.hook = hook;
		}
	}

	/** Keep root status in `working` briefly while a finished worker's report wakes the idle parent. */
	beginReportHandoff(): void {
		if (!this.ctx?.isIdle() || this.handoffMs <= 0) return;
		this.clearHandoff();
		this.handoffTimer = setTimeout(() => {
			this.handoffTimer = undefined;
			this.reconcileRootAndProgress();
		}, this.handoffMs);
		this.handoffTimer.unref?.();
	}

	cancelHandoff(): void {
		if (!this.handoffTimer) return;
		this.clearHandoff();
		this.reconcileRootAndProgress();
	}

	sync(workers: readonly Worker[]): void {
		const running = workers.filter((worker) => worker.status === "running");
		this.lastRunning = running;
		this.hasRunning = running.length > 0;
		if (this.hasRunning) this.clearHandoff();
		this.syncChildRecords(running);
		this.reconcileRootAndProgress();
	}

	dispose(): void {
		this.lastRunning = [];
		this.hasRunning = false;
		this.clearHandoff();
		this.detachTerminal();
		this.runningWorkerIds.clear();
		this.terminalStopped = false;
		this.rootCleared = false;
		this.piStatus = undefined;
		this.lastSessionName = undefined;
		this.rootHeld = false;
		this.lastRootKey = undefined;
		this.piProgress = undefined;
		this.terminalProgressActive = undefined;
		this.ctx = undefined;
	}

	private shouldHold(): boolean {
		return this.hasRunning || this.handoffTimer !== undefined;
	}

	private clearHandoff(): void {
		if (!this.handoffTimer) return;
		clearTimeout(this.handoffTimer);
		this.handoffTimer = undefined;
	}

	private canWriteChildRecords(): boolean {
		return (
			!this.terminalStopped &&
			!this.rootCleared &&
			this.ctx?.mode === "tui" &&
			this.env.PI_PROGRAM_STATUS !== "0" &&
			this.env.TERM !== "dumb" &&
			this.isTTY() &&
			typeof this.terminal?.write === "function"
		);
	}

	private syncChildRecords(running: readonly Worker[]): void {
		const tracked = running.slice(0, MAX_CHILD_RECORDS);
		const trackedSet = new Set(tracked);
		for (const worker of [...this.runningWorkerIds.keys()]) {
			if (!trackedSet.has(worker)) this.runningWorkerIds.delete(worker);
		}
		if (!this.canWriteChildRecords() || !this.terminal) return;

		const usedIds = new Set(this.runningWorkerIds.values());
		const activeIds = new Set<string>();
		for (const worker of tracked) {
			let id = this.runningWorkerIds.get(worker);
			if (!id) {
				id = allocateChildRecordId(worker.name, usedIds);
				usedIds.add(id);
				this.runningWorkerIds.set(worker, id);
			}
			activeIds.add(id);
			const tools = worker.activeToolNames();
			const msg = tools.length > 0 ? tools.join(", ") : "working";
			const sequence = formatChildWorking(id, worker.name, msg);
			if (this.emittedChildren.get(id) !== sequence) {
				this.terminal.write(sequence);
				this.emittedChildren.set(id, sequence);
			}
		}
		for (const id of [...this.emittedChildren.keys()]) {
			if (!activeIds.has(id)) {
				this.terminal.write(formatChildClear(id));
				this.emittedChildren.delete(id);
			}
		}
	}

	private clearAllChildRecords(): void {
		if (this.emittedChildren.size === 0) return;
		if (this.canWriteChildRecords() && this.terminal) {
			this.terminal.write(formatChildClear(CHILD_NAMESPACE));
		}
		this.emittedChildren.clear();
	}

	private workingRootStatus(): ProgramStatus {
		const sessionName = this.ctx?.sessionManager?.getSessionName?.() ?? this.lastSessionName;
		return {
			state: "working",
			app: this.piStatus?.app ?? ROOT_APP,
			...(sessionName ? { message: sessionName } : {}),
		};
	}

	private emitRoot(status: ProgramStatus): void {
		if (!this.hook || !this.terminal) return;
		if (status.state === "clear") {
			this.lastRootKey = undefined;
			this.hook.originalSetProgramStatus.call(this.terminal, status);
			return;
		}
		const key = statusKey(status);
		if (key === this.lastRootKey) return;
		this.lastRootKey = key;
		this.hook.originalSetProgramStatus.call(this.terminal, status);
	}

	private onBeforeTerminalStop(): void {
		// Clear child records explicitly in case Pi did not negotiate OSC 7501 and skips its own root clear.
		this.clearAllChildRecords();
	}

	private onAfterTerminalStop(): void {
		this.terminalStopped = true;
		this.terminalProgressActive = false;
	}

	private onTerminalStart(): void {
		this.terminalStopped = false;
		// ProcessTerminal.start() replays root programStatus, but not child records or progress.
		this.syncChildRecords(this.lastRunning);
		this.reconcileProgress();
	}

	private onPiProgramStatus(status: ProgramStatus): void {
		if (status.state === "clear") {
			this.clearHandoff();
			this.clearAllChildRecords();
			this.rootCleared = true;
			this.piStatus = undefined;
			this.rootHeld = false;
			this.emitRoot(status);
			this.reconcileProgress();
			return;
		}
		const wasCleared = this.rootCleared;
		this.rootCleared = false;
		this.piStatus = status;
		if (status.state === "working" || status.state === "done") {
			this.lastSessionName = status.message;
		}
		if (status.state === "working" || status.state === "blocked") {
			this.clearHandoff();
			this.rootHeld = false;
			this.emitRoot(status);
			if (status.state === "blocked") this.reconcileProgress();
			if (wasCleared && this.hasRunning) this.syncChildRecords(this.lastRunning);
			return;
		}
		if (this.piProgress === true) this.piProgress = false;
		if (this.shouldHold()) {
			this.rootHeld = true;
			this.emitRoot(this.workingRootStatus());
		} else {
			this.rootHeld = false;
			this.emitRoot(status);
			this.reconcileProgress();
		}
		if (wasCleared && this.hasRunning) this.syncChildRecords(this.lastRunning);
	}

	private onPiProgress(active: boolean): void {
		// If Pi turns progress off before we observed it turn on, progress was already active from before attach.
		if (!active && this.terminalProgressActive === undefined && !this.terminalStopped) {
			this.terminalProgressActive = true;
		}
		this.piProgress = active;
		this.reconcileProgress();
	}

	private reconcileProgress(): void {
		if (!this.hook || !this.terminal || this.terminalStopped || this.piProgress === undefined) return;
		const desired = this.piProgress || this.shouldHold();
		if (desired === this.terminalProgressActive) return;
		this.terminalProgressActive = desired;
		this.hook.originalSetProgress.call(this.terminal, desired);
	}

	private reconcileRootAndProgress(): void {
		if (!this.hook || !this.terminal) return;
		if (!this.rootCleared) {
			if (this.shouldHold()) {
				if (this.piStatus?.state !== "blocked" && this.piStatus?.state !== "working") {
					if (this.piStatus !== undefined || this.ctx?.isIdle()) {
						this.rootHeld = true;
						this.emitRoot(this.workingRootStatus());
					}
				}
			} else if (this.rootHeld) {
				this.rootHeld = false;
				this.emitRoot(this.piStatus ?? { state: "idle", app: ROOT_APP });
			}
		}
		this.reconcileProgress();
	}

	private detachTerminal(): void {
		this.clearAllChildRecords();
		if (this.hook && this.terminal) {
			if (this.rootHeld && !this.rootCleared) {
				this.rootHeld = false;
				this.emitRoot(this.piStatus ?? { state: "idle", app: ROOT_APP });
			}
			if (!this.terminalStopped && this.piProgress === false && this.terminalProgressActive === true) {
				this.terminalProgressActive = false;
				this.hook.originalSetProgress.call(this.terminal, false);
			}
			if (this.hook.owner === this) {
				this.hook.owner = undefined;
				const canRestoreCore =
					this.terminal.setProgramStatus === this.hook.wrappedSetProgramStatus &&
					this.terminal.setProgress === this.hook.wrappedSetProgress;
				const canRestoreStart = !this.hook.wrappedStart || this.terminal.start === this.hook.wrappedStart;
				const canRestoreStop = !this.hook.wrappedStop || this.terminal.stop === this.hook.wrappedStop;
				if (canRestoreCore && canRestoreStart && canRestoreStop) {
					this.terminal.setProgramStatus = this.hook.originalSetProgramStatus;
					this.terminal.setProgress = this.hook.originalSetProgress;
					if (this.hook.originalStart) this.terminal.start = this.hook.originalStart;
					if (this.hook.originalStop) this.terminal.stop = this.hook.originalStop;
					delete this.terminal[HOOK];
				}
			}
		}
		this.hook = undefined;
		this.terminal = undefined;
	}
}
