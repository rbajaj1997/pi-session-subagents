import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ProgramStatus, Terminal } from "@earendil-works/pi-tui";
import { clip } from "../text";
import type { Worker } from "../worker";

const ROOT_ID = "subagents";
const MAX_RECORDS = 60;
const PROBE_WIDGET = "subagents-program-status-probe";
const RELEASE_GRACE_MS = 100;
const NATIVE_CACHE_KEY = Symbol.for("pi-session-subagents.native-status.v1");

export interface ProgramStatusSync {
	sync(workers: readonly Worker[]): void;
	dispose(): void;
}

type StatusTerminal = Pick<Terminal, "setProgramStatus">;

const osc = (...pairs: string[]): string => `\x1b]7501;${pairs.join(":")}\x1b\\`;
const base64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");
const isQuiet = (state: ProgramStatus["state"]): boolean => state === "idle" || state === "done";
const effectiveStatus = (native: ProgramStatus, holding: boolean): ProgramStatus =>
	holding && isQuiet(native.state) ? { ...native, state: "working" } : native;

function nativeStatusCache(): WeakMap<StatusTerminal, ProgramStatus> {
	const globals = globalThis as Record<symbol, WeakMap<StatusTerminal, ProgramStatus> | undefined>;
	let cache = globals[NATIVE_CACHE_KEY];
	if (!cache) {
		cache = new WeakMap();
		globals[NATIVE_CACHE_KEY] = cache;
	}
	return cache;
}

function probeTerminal(ctx: ExtensionContext): StatusTerminal | undefined {
	if (ctx.mode !== "tui" || process.env.PI_PROGRAM_STATUS === "0") return undefined;
	if (typeof ctx.ui?.setWidget !== "function") return undefined;
	let terminal: StatusTerminal | undefined;
	try {
		ctx.ui.setWidget(PROBE_WIDGET, (tui) => {
			terminal = tui.terminal;
			return { render: () => [], invalidate: () => {} };
		});
	} catch {
		// Some UI adapters cannot instantiate a widget until their host has finished mounting.
		return undefined;
	} finally {
		try {
			ctx.ui.setWidget(PROBE_WIDGET, undefined);
		} catch {
			// The probe is best-effort; status reporting can still publish child records.
		}
	}
	return typeof terminal?.setProgramStatus === "function" ? terminal : undefined;
}

/**
 * Decorates `terminal.setProgramStatus` so Pi's root OSC 7501 status stays `working` while any
 * worker runs, without altering `ctx.isIdle()`, `blocked`, `error`, or `clear`.
 */
class RootHold {
	private native: ProgramStatus;
	private running = false;
	private grace = false;
	private graceTimer: ReturnType<typeof setTimeout> | undefined;
	private active = true;
	private lastKey: string | undefined;
	private readonly original: Terminal["setProgramStatus"];
	private readonly wrapper: Terminal["setProgramStatus"];

	constructor(
		private readonly terminal: StatusTerminal,
		initial: ProgramStatus,
	) {
		this.native = initial;
		this.original = terminal.setProgramStatus;
		this.wrapper = (status) => this.onStatus(status);
		terminal.setProgramStatus = this.wrapper;
	}

	setRunning(next: boolean): void {
		if (next === this.running) return;
		this.running = next;
		if (next) {
			this.cancelGrace();
			this.emit();
			return;
		}
		this.grace = true;
		this.graceTimer = setTimeout(() => {
			this.graceTimer = undefined;
			this.grace = false;
			this.emit();
		}, RELEASE_GRACE_MS);
		this.graceTimer.unref?.();
	}

	dispose(): void {
		const wasHolding = this.running || this.grace;
		this.running = false;
		this.cancelGrace();
		if (wasHolding) this.emit();
		this.active = false;
		if (this.terminal.setProgramStatus === this.wrapper) this.terminal.setProgramStatus = this.original;
	}

	private onStatus(status: ProgramStatus): void {
		if (!this.active) {
			this.original.call(this.terminal, status);
			return;
		}
		this.native = { ...status };
		nativeStatusCache().set(this.terminal, this.native);
		if (!isQuiet(status.state)) this.cancelGrace();
		this.emit();
	}

	private cancelGrace(): void {
		if (!this.graceTimer) return;
		clearTimeout(this.graceTimer);
		this.graceTimer = undefined;
		this.grace = false;
	}

	private emit(): void {
		if (!this.active) return;
		const status = effectiveStatus(this.native, this.running || this.grace);
		const key = JSON.stringify(status);
		if (key === this.lastKey) return;
		this.lastKey = key;
		this.original.call(this.terminal, status);
	}
}

function createRootHold(ctx: ExtensionContext, resume: boolean): RootHold | undefined {
	const terminal = probeTerminal(ctx);
	if (!terminal) return undefined;
	const sessionName = ctx.sessionManager.getSessionName();
	const initial: ProgramStatus = {
		state: ctx.isIdle() ? "idle" : "working",
		app: "pi",
		...(sessionName ? { message: sessionName } : {}),
	};
	return new RootHold(terminal, (resume && nativeStatusCache().get(terminal)) || initial);
}

/**
 * Keeps Pi's root OSC 7501 status in `working` and reports running workers as OSC 7501 child
 * records `subagents/<name>`. Worker names are already valid id segments (see Roster.uniqueName).
 */
export function programStatus(ctx: ExtensionContext, resume = false): ProgramStatusSync {
	const root = createRootHold(ctx, resume);
	const childrenEnabled =
		ctx.mode === "tui" &&
		process.stdout.isTTY &&
		process.env.TERM !== "dumb" &&
		process.env.PI_PROGRAM_STATUS !== "0";
	const sent = new Map<string, string>();
	const write = (sequence: string): void => {
		process.stdout.write(sequence);
	};
	// Terminals drop child records while Pi is suspended.
	const replay = (): void => {
		for (const sequence of sent.values()) write(sequence);
	};
	if (childrenEnabled) process.on("SIGCONT", replay);

	return {
		sync(workers) {
			const running = workers.filter((worker) => worker.status === "running");
			root?.setRunning(running.length > 0);
			if (!childrenEnabled) return;
			const records = new Map(
				running.slice(0, MAX_RECORDS).map((worker): [string, string] => {
					const id = `${ROOT_ID}/${worker.name}`;
					const message = worker.pendingToolNames().join(", ") || "working";
					return [
						id,
						osc(
							"state=working",
							`id=${id}`,
							"app=pi-subagents",
							`title=${base64(worker.name)}`,
							`msg=${base64(clip(message, 2000))}`,
						),
					];
				}),
			);
			for (const id of sent.keys()) {
				if (records.has(id)) continue;
				write(osc("state=clear", `id=${id}`));
				sent.delete(id);
			}
			for (const [id, sequence] of records) {
				if (sent.get(id) === sequence) continue;
				write(sequence);
				sent.set(id, sequence);
			}
		},
		dispose() {
			root?.dispose();
			process.off("SIGCONT", replay);
			if (sent.size > 0) write(osc("state=clear", `id=${ROOT_ID}`));
			sent.clear();
		},
	};
}
