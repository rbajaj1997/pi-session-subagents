import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, ProgramStatus, Terminal, TUI } from "@earendil-works/pi-tui";
import { Roster } from "../src/roster";
import { allocateChildRecordId, childRecordId, SubagentProgramStatus } from "../src/ui/program-status";
import { Worker } from "../src/worker";
import { ControlledSession } from "./helpers/session";

const theme = { fg: (_color: unknown, text: string) => text, bold: (text: string) => text } as Theme;

function decodeOsc7501(sequence: string): Record<string, string> {
	assert.ok(
		sequence.startsWith("\x1b]7501;") && sequence.endsWith("\x1b\\"),
		`Expected OSC 7501 sequence, got: ${JSON.stringify(sequence)}`,
	);
	const body = sequence.slice("\x1b]7501;".length, -"\x1b\\".length);
	const record: Record<string, string> = {};
	for (const pair of body.split(":")) {
		const eq = pair.indexOf("=");
		assert.notEqual(eq, -1, `Malformed pair: ${pair}`);
		const key = pair.slice(0, eq);
		const value = pair.slice(eq + 1);
		record[key] = key === "title" || key === "msg" ? Buffer.from(value, "base64").toString("utf8") : value;
	}
	return record;
}

class FakeTerminal {
	readonly writes: string[] = [];
	readonly statuses: ProgramStatus[] = [];
	readonly progress: boolean[] = [];
	progressActive: boolean;
	stopped = false;

	constructor({ initialProgress = false } = {}) {
		this.progressActive = initialProgress;
	}

	start(_onInput: (data: string) => void, _onResize: () => void): void {
		this.stopped = false;
	}

	stop(): void {
		this.stopped = true;
		this.progressActive = false;
	}

	write(data: string): void {
		this.writes.push(data);
	}

	setProgramStatus(status: ProgramStatus): void {
		this.statuses.push({ ...status });
	}

	setProgress(active: boolean): void {
		this.progressActive = active;
		this.progress.push(active);
	}

	asTerminal(): Terminal {
		return this as unknown as Terminal;
	}
}

function makeWorker(t: TestContext, name: string, task?: string, session = new ControlledSession()): Worker {
	const created = new Worker(
		name,
		session.asAgentSession(),
		{ modelLabel: "example/small", cwd: "/workspace", requestedTools: [], warnings: [] },
		() => {},
	);
	if (task) created.start(task);
	t.after(() => created.close());
	return created;
}

function makeContext({
	mode = "tui",
	idle = false,
	sessionName,
}: {
	mode?: ExtensionContext["mode"];
	idle?: boolean;
	sessionName?: string;
} = {}) {
	let isIdle = idle;
	const ctx = {
		mode,
		hasUI: mode === "tui",
		isIdle: () => isIdle,
		sessionManager: { getSessionName: () => sessionName },
	} as unknown as ExtensionContext;
	return {
		ctx,
		setIdle: (next: boolean) => {
			isIdle = next;
		},
	};
}

test("childRecordId and allocateChildRecordId produce valid 32-byte segments and disambiguate collisions", () => {
	assert.equal(childRecordId("scout"), "subagents/scout");
	const longA = "a-very-long-worker-name-exceeding-thirty-two-bytes-alpha";
	const longB = "a-very-long-worker-name-exceeding-thirty-two-bytes-beta";
	const idA = childRecordId(longA);
	const idB = childRecordId(longB);
	assert.notEqual(idA, idB);

	// A short name matching a long name's hashed segment gets a unique disambiguated id.
	const collidingShortName = idA.slice("subagents/".length);
	const used = new Set<string>([idA]);
	const disambiguated = allocateChildRecordId(collidingShortName, used);
	assert.notEqual(disambiguated, idA);

	for (const id of [idA, idB, disambiguated]) {
		const [ns, segment] = id.split("/");
		assert.equal(ns, "subagents");
		assert.ok(segment.length <= 32, `Segment too long: ${segment}`);
		assert.match(segment, /^[A-Za-z0-9_.+-]{1,32}$/);
	}
});

test("running workers emit deduplicated OSC 7501 child records with known tool names only, then clear on end", async (t) => {
	const terminal = new FakeTerminal();
	const tracker = new SubagentProgramStatus({ env: { TERM: "xterm-256color" }, isTTY: () => true });
	const { ctx } = makeContext({ mode: "tui" });
	tracker.attach(ctx);
	tracker.attachTerminal(terminal.asTerminal());
	t.after(() => tracker.dispose());

	const session = new ControlledSession();
	session.enabledTools = ["read", "grep"];
	session.callableTools = ["read", "grep", "tool_search"];
	session.state.streamingMessage = {
		role: "assistant",
		content: [{ type: "text", text: "Secret streaming prose that must not leak" }],
	};
	const scout = makeWorker(t, "scout", "Secret task prompt", session);

	tracker.sync([scout]);
	tracker.sync([scout]);
	assert.equal(terminal.writes.length, 1);
	assert.deepEqual(decodeOsc7501(terminal.writes[0]), {
		state: "working",
		id: "subagents/scout",
		app: "pi-subagents",
		title: "scout",
		msg: "working",
	});

	// Unknown or hallucinated tool names are filtered out; known active/callable tools are reported.
	session.state.messages.push({
		role: "assistant",
		content: [
			{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "/etc/secret" } },
			{ type: "toolCall", id: "call-2", name: "hallucinated_secret_tool", arguments: {} },
			{ type: "toolCall", id: "call-3", name: "grep", arguments: { pattern: "token" } },
		],
	} as never);
	session.state.pendingToolCalls.add("call-1");
	session.state.pendingToolCalls.add("call-2");
	session.state.pendingToolCalls.add("call-3");

	tracker.sync([scout]);
	tracker.sync([scout]);
	assert.equal(terminal.writes.length, 2);
	assert.deepEqual(decodeOsc7501(terminal.writes[1]), {
		state: "working",
		id: "subagents/scout",
		app: "pi-subagents",
		title: "scout",
		msg: "read, grep",
	});

	// If only an unknown tool name is pending, fall back to "working".
	session.state.pendingToolCalls.delete("call-1");
	session.state.pendingToolCalls.delete("call-3");
	tracker.sync([scout]);
	assert.equal(terminal.writes.length, 3);
	assert.deepEqual(decodeOsc7501(terminal.writes[2]), {
		state: "working",
		id: "subagents/scout",
		app: "pi-subagents",
		title: "scout",
		msg: "working",
	});

	session.requests[0].finish();
	await scout.settled();
	tracker.sync([scout]);
	tracker.sync([scout]);
	assert.equal(terminal.writes.length, 4);
	assert.deepEqual(decodeOsc7501(terminal.writes[3]), {
		state: "clear",
		id: "subagents/scout",
	});
});

test("child records are suppressed outside TUI, without TTY, on dumb terminals, or when PI_PROGRAM_STATUS=0", (t) => {
	const cases = [
		{ mode: "rpc" as const, env: { TERM: "xterm-256color" }, tty: true },
		{ mode: "tui" as const, env: { TERM: "xterm-256color" }, tty: false },
		{ mode: "tui" as const, env: { TERM: "dumb" }, tty: true },
		{ mode: "tui" as const, env: { TERM: "xterm-256color", PI_PROGRAM_STATUS: "0" }, tty: true },
	];
	for (const entry of cases) {
		const terminal = new FakeTerminal();
		const tracker = new SubagentProgramStatus({ env: entry.env, isTTY: () => entry.tty });
		const { ctx } = makeContext({ mode: entry.mode });
		tracker.attach(ctx);
		tracker.attachTerminal(terminal.asTerminal());
		const scout = makeWorker(t, "scout", "Work");
		tracker.sync([scout]);
		assert.deepEqual(terminal.writes, []);
		tracker.dispose();
	}
});

test("root status and progress stay working when parent settles, let blocked win, and restore resting status on stop", (t) => {
	const terminal = new FakeTerminal({ initialProgress: true });
	const rawTerminal = terminal.asTerminal();
	const tracker = new SubagentProgramStatus({ env: { TERM: "xterm-256color" }, isTTY: () => true });
	const { ctx, setIdle } = makeContext({ mode: "tui", idle: false, sessionName: "auth-refactor" });
	tracker.attach(ctx);
	tracker.attachTerminal(rawTerminal);
	t.after(() => tracker.dispose());

	const scout = makeWorker(t, "scout", "Inspect auth");
	tracker.sync([scout]);

	// Parent settles while scout still runs: Pi sends setProgress(false) and state=done.
	setIdle(true);
	rawTerminal.setProgress(false);
	rawTerminal.setProgramStatus({ state: "done", app: "pi", message: "auth-refactor" });

	assert.equal(terminal.progressActive, true);
	assert.deepEqual(terminal.progress, []);
	assert.deepEqual(terminal.statuses, [{ state: "working", app: "pi", message: "auth-refactor" }]);

	// A blocking dialog overrides background work until dismissed.
	rawTerminal.setProgramStatus({ state: "blocked", app: "pi", kind: "question", message: "Pick a model" });
	assert.deepEqual(terminal.statuses.at(-1), {
		state: "blocked",
		app: "pi",
		kind: "question",
		message: "Pick a model",
	});

	// Closing the dialog makes Pi re-send its resting done status; we return to working.
	rawTerminal.setProgramStatus({ state: "done", app: "pi", message: "auth-refactor" });
	assert.deepEqual(terminal.statuses.at(-1), { state: "working", app: "pi", message: "auth-refactor" });

	// Stopping the worker restores Pi's resting status and clears progress.
	tracker.sync([]);
	assert.deepEqual(terminal.statuses.at(-1), { state: "done", app: "pi", message: "auth-refactor" });
	assert.equal(terminal.progressActive, false);
	assert.deepEqual(terminal.progress, [false]);
});

test("error resting status stays hidden behind working while a worker runs and restores cleanly without leaking the error into working", (t) => {
	const terminal = new FakeTerminal();
	const rawTerminal = terminal.asTerminal();
	const tracker = new SubagentProgramStatus({ env: { TERM: "xterm-256color" }, isTTY: () => true });
	const { ctx, setIdle } = makeContext({ mode: "tui", idle: false, sessionName: "billing" });
	tracker.attach(ctx);
	tracker.attachTerminal(rawTerminal);
	t.after(() => tracker.dispose());

	const scout = makeWorker(t, "scout", "Inspect billing");
	tracker.sync([scout]);

	setIdle(true);
	rawTerminal.setProgramStatus({ state: "error", app: "pi", message: "Rate limit exceeded" });
	assert.deepEqual(terminal.statuses, [{ state: "working", app: "pi", message: "billing" }]);

	tracker.sync([]);
	assert.deepEqual(terminal.statuses.at(-1), { state: "error", app: "pi", message: "Rate limit exceeded" });
});

test("explicit root clear suppresses re-assertion and child writes until Pi reports again, and progress stays untouched if Pi never used it", (t) => {
	const terminal = new FakeTerminal();
	const rawTerminal = terminal.asTerminal();
	const tracker = new SubagentProgramStatus({ env: { TERM: "xterm-256color" }, isTTY: () => true });
	const { ctx } = makeContext({ mode: "tui", idle: true, sessionName: "clear-test" });
	tracker.attach(ctx);
	tracker.attachTerminal(rawTerminal);
	t.after(() => tracker.dispose());

	const scout = makeWorker(t, "scout", "Work");
	tracker.sync([scout]);
	assert.deepEqual(terminal.statuses, [{ state: "working", app: "pi", message: "clear-test" }]);
	assert.equal(terminal.writes.length, 1);
	assert.deepEqual(terminal.progress, []);

	// Pi sends an explicit clear while scout still runs: child namespace clears, clear passes through, and ticks do not re-assert.
	rawTerminal.setProgramStatus({ state: "clear" });
	assert.deepEqual(terminal.statuses.at(-1), { state: "clear" });
	assert.equal(terminal.writes.length, 2);
	assert.deepEqual(decodeOsc7501(terminal.writes[1]), { state: "clear", id: "subagents" });
	tracker.sync([scout]);
	assert.equal(terminal.statuses.length, 2);
	assert.equal(terminal.writes.length, 2);

	// Once Pi reports a non-clear resting status again, root working and child records resume.
	rawTerminal.setProgramStatus({ state: "idle", app: "pi" });
	assert.deepEqual(terminal.statuses.at(-1), { state: "working", app: "pi", message: "clear-test" });
	assert.equal(terminal.writes.length, 3);
	assert.deepEqual(decodeOsc7501(terminal.writes[2]), {
		state: "working",
		id: "subagents/scout",
		app: "pi-subagents",
		title: "scout",
		msg: "working",
	});
	assert.deepEqual(terminal.progress, []);
});

test("terminal stop clears child records, blocks progress writes while stopped, and start replays both Pi and held progress", (t) => {
	const terminal = new FakeTerminal({ initialProgress: true });
	const rawTerminal = terminal.asTerminal();
	const tracker = new SubagentProgramStatus({ env: { TERM: "xterm-256color" }, isTTY: () => true });
	const { ctx, setIdle } = makeContext({ mode: "tui", idle: false, sessionName: "restart-test" });
	tracker.attach(ctx);
	tracker.attachTerminal(rawTerminal);
	t.after(() => tracker.dispose());

	const scout = makeWorker(t, "scout", "Work");
	tracker.sync([scout]);
	setIdle(true);
	rawTerminal.setProgress(false);
	rawTerminal.setProgramStatus({ state: "done", app: "pi", message: "restart-test" });
	assert.equal(terminal.progressActive, true);
	assert.equal(terminal.writes.length, 1);

	// Simulate TUI mode switch / suspend / external editor: child namespace is cleared before stop.
	rawTerminal.stop();
	assert.equal(terminal.progressActive, false);
	assert.equal(terminal.writes.length, 2);
	assert.deepEqual(decodeOsc7501(terminal.writes[1]), { state: "clear", id: "subagents" });

	// Ticks and Pi progress calls while stopped must not leak into the external editor or shell.
	tracker.sync([scout]);
	rawTerminal.setProgress(true);
	assert.equal(terminal.writes.length, 2);
	assert.equal(terminal.progressActive, false);

	// Restart replays child records and restores Pi's requested progress.
	rawTerminal.start(
		() => {},
		() => {},
	);
	assert.equal(terminal.writes.length, 3);
	assert.deepEqual(decodeOsc7501(terminal.writes[2]), {
		state: "working",
		id: "subagents/scout",
		app: "pi-subagents",
		title: "scout",
		msg: "working",
	});
	assert.equal(terminal.progressActive, true);

	// Stop again while Pi has progress active (with no subagents), then restart: Pi's active progress is restored.
	tracker.sync([]);
	rawTerminal.stop();
	assert.equal(terminal.progressActive, false);
	rawTerminal.start(
		() => {},
		() => {},
	);
	assert.equal(terminal.progressActive, true);
});

test("colliding short and long worker names keep stable child record ids when the long-named worker finishes", async (t) => {
	const terminal = new FakeTerminal();
	const tracker = new SubagentProgramStatus({ env: { TERM: "xterm-256color" }, isTTY: () => true });
	const { ctx } = makeContext({ mode: "tui" });
	tracker.attach(ctx);
	tracker.attachTerminal(terminal.asTerminal());
	t.after(() => tracker.dispose());

	const longName = "a-very-long-worker-name-exceeding-thirty-two-bytes-alpha";
	const baseId = childRecordId(longName);
	const collidingShortName = baseId.slice("subagents/".length);
	const longSession = new ControlledSession();
	const shortSession = new ControlledSession();
	const longWorker = makeWorker(t, longName, "Long work", longSession);
	const shortWorker = makeWorker(t, collidingShortName, "Short work", shortSession);

	tracker.sync([longWorker, shortWorker]);
	assert.equal(terminal.writes.length, 2);
	const firstRecord = decodeOsc7501(terminal.writes[0]);
	const secondRecord = decodeOsc7501(terminal.writes[1]);
	assert.equal(firstRecord.id, baseId);
	assert.notEqual(secondRecord.id, baseId);

	// When the long-named worker finishes, only its id clears; the short worker keeps its assigned id.
	longSession.requests[0].finish();
	await longWorker.settled();
	tracker.sync([longWorker, shortWorker]);
	assert.equal(terminal.writes.length, 3);
	assert.deepEqual(decodeOsc7501(terminal.writes[2]), { state: "clear", id: baseId });
});

test("report handoff avoids a done flicker while waking an idle parent, falls back on timeout, and releases progress on blocked or clear", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const terminal = new FakeTerminal({ initialProgress: true });
	const rawTerminal = terminal.asTerminal();
	const tracker = new SubagentProgramStatus({ env: { TERM: "xterm-256color" }, isTTY: () => true, handoffMs: 500 });
	const { ctx, setIdle } = makeContext({ mode: "tui", idle: false, sessionName: "handoff-test" });
	tracker.attach(ctx);
	tracker.attachTerminal(rawTerminal);
	t.after(() => tracker.dispose());

	const scout = makeWorker(t, "scout", "Work");
	tracker.sync([scout]);
	setIdle(true);
	rawTerminal.setProgress(false);
	rawTerminal.setProgramStatus({ state: "done", app: "pi", message: "handoff-test" });
	assert.deepEqual(terminal.statuses, [{ state: "working", app: "pi", message: "handoff-test" }]);
	assert.equal(terminal.progressActive, true);

	// Last worker finishes and hands off to the parent turn.
	tracker.beginReportHandoff();
	tracker.sync([]);
	assert.deepEqual(terminal.statuses, [{ state: "working", app: "pi", message: "handoff-test" }]);
	assert.equal(terminal.progressActive, true);
	assert.deepEqual(decodeOsc7501(terminal.writes.at(-1) ?? ""), { state: "clear", id: "subagents/scout" });

	// Parent turn wakes up and later settles cleanly.
	setIdle(false);
	rawTerminal.setProgramStatus({ state: "working", app: "pi", message: "handoff-test" });
	rawTerminal.setProgress(true);
	setIdle(true);
	rawTerminal.setProgress(false);
	rawTerminal.setProgramStatus({ state: "done", app: "pi", message: "handoff-test" });
	assert.deepEqual(terminal.statuses, [
		{ state: "working", app: "pi", message: "handoff-test" },
		{ state: "done", app: "pi", message: "handoff-test" },
	]);
	assert.equal(terminal.progressActive, false);

	// Second run: handoff expires without a parent turn starting, restoring resting state.
	const second = makeWorker(t, "reviewer", "Review");
	tracker.sync([second]);
	assert.deepEqual(terminal.statuses.at(-1), { state: "working", app: "pi", message: "handoff-test" });
	assert.equal(terminal.progressActive, true);
	tracker.beginReportHandoff();
	tracker.sync([]);
	assert.deepEqual(terminal.statuses.at(-1), { state: "working", app: "pi", message: "handoff-test" });
	t.mock.timers.tick(500);
	assert.deepEqual(terminal.statuses.at(-1), { state: "done", app: "pi", message: "handoff-test" });
	assert.equal(terminal.progressActive, false);

	// Third run: a blocking dialog during handoff cancels handoff and immediately releases held progress.
	const third = makeWorker(t, "tester", "Test");
	tracker.sync([third]);
	assert.equal(terminal.progressActive, true);
	tracker.beginReportHandoff();
	tracker.sync([]);
	assert.equal(terminal.progressActive, true);
	rawTerminal.setProgramStatus({ state: "blocked", app: "pi", kind: "question", message: "Approve?" });
	assert.deepEqual(terminal.statuses.at(-1), {
		state: "blocked",
		app: "pi",
		kind: "question",
		message: "Approve?",
	});
	assert.equal(terminal.progressActive, false);

	// Fourth run: an explicit clear during handoff cancels handoff and immediately releases held progress.
	rawTerminal.setProgramStatus({ state: "done", app: "pi", message: "handoff-test" });
	const fourth = makeWorker(t, "builder", "Build");
	tracker.sync([fourth]);
	assert.equal(terminal.progressActive, true);
	tracker.beginReportHandoff();
	tracker.sync([]);
	assert.equal(terminal.progressActive, true);
	rawTerminal.setProgramStatus({ state: "clear" });
	assert.deepEqual(terminal.statuses.at(-1), { state: "clear" });
	assert.equal(terminal.progressActive, false);

	// Fifth run: terminal progress is disabled in settings either before or during the report turn,
	// so Pi stops calling setProgress; settling the report turn still clears held or active progress.
	rawTerminal.setProgramStatus({ state: "done", app: "pi", message: "handoff-test" });
	const fifth = makeWorker(t, "auditor", "Audit");
	tracker.sync([fifth]);
	assert.equal(terminal.progressActive, true);
	tracker.beginReportHandoff();
	tracker.sync([]);
	setIdle(false);
	rawTerminal.setProgramStatus({ state: "working", app: "pi", message: "handoff-test" });
	assert.equal(terminal.progressActive, true);
	setIdle(true);
	rawTerminal.setProgramStatus({ state: "done", app: "pi", message: "handoff-test" });
	assert.equal(terminal.progressActive, false);

	setIdle(false);
	rawTerminal.setProgramStatus({ state: "working", app: "pi", message: "handoff-test" });
	rawTerminal.setProgress(true);
	assert.equal(terminal.progressActive, true);
	setIdle(true);
	rawTerminal.setProgramStatus({ state: "done", app: "pi", message: "handoff-test" });
	assert.equal(terminal.progressActive, false);
});

test("Roster integrates with SubagentWidget to keep the main session working and cleans up terminal hooks on dispose", async () => {
	const terminal = new FakeTerminal({ initialProgress: true });
	const rawTerminal = terminal.asTerminal();
	const originalSetProgramStatus = rawTerminal.setProgramStatus;
	const originalSetProgress = rawTerminal.setProgress;
	const originalStart = rawTerminal.start;
	const originalStop = rawTerminal.stop;
	const tui = { mode: "fullscreen", terminal: rawTerminal, requestRender: () => {} } as unknown as TUI;

	let parentIdle = false;
	const created: ControlledSession[] = [];
	const sent: unknown[] = [];
	const pi = {
		getActiveTools: () => ["read", "spawn_subagent", "manage_subagents"],
		getThinkingLevel: () => "medium",
		sendMessage: (message: unknown) => {
			sent.push(message);
		},
	} satisfies Partial<ExtensionAPI>;

	const programStatus = new SubagentProgramStatus({ env: { TERM: "xterm-256color" }, isTTY: () => true });
	const roster = new Roster(
		pi as ExtensionAPI,
		async () => {
			const session = new ControlledSession();
			created.push(session);
			return { session: session.asAgentSession(), modelLabel: "example/small", warnings: [] };
		},
		programStatus,
	);
	const ctx = {
		cwd: process.cwd(),
		mode: "tui",
		hasUI: true,
		isIdle: () => parentIdle,
		sessionManager: { getSessionName: () => "main-session" },
		ui: {
			notify: () => {},
			setWidget: (_key: string, factory?: (tui: TUI, theme: Theme) => Component) => {
				factory?.(tui, theme);
			},
		},
	} as unknown as ExtensionContext;
	roster.attach(ctx);

	const scout = await roster.spawn({ name: "scout", task: "Map repository" }, ctx);
	assert.equal(terminal.writes.length, 1);
	assert.deepEqual(decodeOsc7501(terminal.writes[0]), {
		state: "working",
		id: "subagents/scout",
		app: "pi-subagents",
		title: "scout",
		msg: "working",
	});

	// Parent settles while scout keeps running: terminal stays working.
	parentIdle = true;
	rawTerminal.setProgress(false);
	rawTerminal.setProgramStatus({ state: "done", app: "pi", message: "main-session" });
	assert.deepEqual(terminal.statuses, [{ state: "working", app: "pi", message: "main-session" }]);
	assert.equal(terminal.progressActive, true);

	// Scout finishes and delivers a report; child clears and root stays working for handoff.
	created[0].assistant("Mapped.");
	created[0].requests[0].finish();
	await scout.settled();
	assert.equal(sent.length, 1);
	assert.deepEqual(decodeOsc7501(terminal.writes.at(-1) ?? ""), { state: "clear", id: "subagents/scout" });
	assert.deepEqual(terminal.statuses, [{ state: "working", app: "pi", message: "main-session" }]);

	// Parent processes report and settles -> now terminal receives done and progress false.
	parentIdle = false;
	rawTerminal.setProgramStatus({ state: "working", app: "pi", message: "main-session" });
	rawTerminal.setProgress(true);
	parentIdle = true;
	rawTerminal.setProgress(false);
	rawTerminal.setProgramStatus({ state: "done", app: "pi", message: "main-session" });
	assert.deepEqual(terminal.statuses, [
		{ state: "working", app: "pi", message: "main-session" },
		{ state: "done", app: "pi", message: "main-session" },
	]);
	assert.equal(terminal.progressActive, false);

	// Dispose restores all wrapped methods on the terminal.
	await roster.dispose();
	assert.equal(rawTerminal.setProgramStatus, originalSetProgramStatus);
	assert.equal(rawTerminal.setProgress, originalSetProgress);
	assert.equal(rawTerminal.start, originalStart);
	assert.equal(rawTerminal.stop, originalStop);
});

test("Roster hooks the terminal on session start before any worker exists, preventing OSC leaks into an external editor and preserving initial progress across restart", async (t) => {
	const terminal = new FakeTerminal();
	const rawTerminal = terminal.asTerminal();
	const tui = { mode: "fullscreen", terminal: rawTerminal, requestRender: () => {} } as unknown as TUI;
	const widgetCalls: { key: string; registered: boolean }[] = [];

	const pi = {
		getActiveTools: () => ["read", "spawn_subagent", "manage_subagents"],
		getThinkingLevel: () => "medium",
		sendMessage: () => {},
	} satisfies Partial<ExtensionAPI>;

	const programStatus = new SubagentProgramStatus({ env: { TERM: "xterm-256color" }, isTTY: () => true });
	const roster = new Roster(
		pi as unknown as ExtensionAPI,
		async () => ({ session: new ControlledSession().asAgentSession(), modelLabel: "example/small", warnings: [] }),
		programStatus,
	);
	const ctx = {
		cwd: process.cwd(),
		mode: "tui",
		hasUI: true,
		isIdle: () => false,
		sessionManager: { getSessionName: () => "early-hook" },
		ui: {
			notify: () => {},
			setWidget: (key: string, factory?: (tui: TUI, theme: Theme) => Component) => {
				widgetCalls.push({ key, registered: factory !== undefined });
				factory?.(tui, theme);
			},
		},
	} as unknown as ExtensionContext;

	roster.attach(ctx);
	t.after(() => roster.dispose());

	// Probe registered and immediately removed itself without leaving a visible widget behind.
	assert.equal(widgetCalls.length, 2);
	assert.equal(widgetCalls[0].registered, true);
	assert.equal(widgetCalls[1].registered, false);

	// Pi enables progress on turn 1 before any worker is spawned, then stops terminal (e.g. external editor).
	rawTerminal.setProgress(true);
	assert.equal(terminal.progressActive, true);
	rawTerminal.stop();
	assert.equal(terminal.progressActive, false);

	// First worker spawns while the terminal is stopped: no child OSC leaks into the external editor.
	await roster.spawn({ name: "scout", task: "Background work" }, ctx);
	assert.deepEqual(terminal.writes, []);
	assert.equal(terminal.progressActive, false);

	// When the terminal restarts, both the child record and Pi's initial progress are replayed.
	rawTerminal.start(
		() => {},
		() => {},
	);
	assert.equal(terminal.writes.length, 1);
	assert.deepEqual(decodeOsc7501(terminal.writes[0]), {
		state: "working",
		id: "subagents/scout",
		app: "pi-subagents",
		title: "scout",
		msg: "working",
	});
	assert.equal(terminal.progressActive, true);
});
