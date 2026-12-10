import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, ProgramStatus, Terminal, TUI } from "@earendil-works/pi-tui";
import { finish, heldResponse, setup, text } from "./helpers/pi";

function capture(t: TestContext, isTTY: boolean) {
	const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
	Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: isTTY });
	t.after(() => {
		if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
		else Reflect.deleteProperty(process.stdout, "isTTY");
	});
	const writes: string[] = [];
	const write = process.stdout.write.bind(process.stdout);
	t.mock.method(process.stdout, "write", (chunk: string | Uint8Array) => {
		if (typeof chunk === "string" && chunk.startsWith("\x1b]7501;")) {
			writes.push(chunk);
			return true;
		}
		return write(chunk);
	});
	return () =>
		writes.map((line) =>
			Object.fromEntries(
				line
					.slice(7, -2)
					.split(":")
					.map((part) => {
						const equal = part.indexOf("=");
						const key = part.slice(0, equal);
						const value = part.slice(equal + 1);
						return [key, key === "title" || key === "msg" ? Buffer.from(value, "base64").toString() : value];
					}),
			),
		);
}

test("OSC 7501 publishes known tool names only, deduplicates status, replays it on resume and clears on finish", async (t) => {
	const records = capture(t, true);
	const { session, parent, worker, spawn, install, manage } = await setup(t, { mode: "tui" });
	t.mock.timers.enable({ apis: ["setInterval"] });
	const toolName = "private_note_invalid_tool";
	const attempted = Promise.withResolvers<void>();
	const known = Promise.withResolvers<void>();
	const continueTool = Promise.withResolvers<void>();
	t.after(() => continueTool.resolve());
	install((pi) => {
		pi.on("tool_call", async (event) => {
			if (event.toolName !== "read") return;
			known.resolve();
			await continueTool.promise;
		});
		pi.on("tool_execution_start", ({ toolName: name }) => {
			if (name !== toolName) return;
			t.mock.timers.tick(90);
			attempted.resolve();
		});
	});
	const gate = heldResponse("Done.");
	worker.setResponses([
		fauxAssistantMessage([fauxToolCall(toolName, {}), fauxToolCall("read", { path: "private-file-name" })]),
		gate.respond,
	]);
	const result = await spawn({ name: "scout", task: "Review a note." });
	assert.equal(result.isError, false);
	await attempted.promise;
	try {
		await known.promise;
		t.mock.timers.tick(180);
		assert.deepEqual(
			records().map((record) => record.msg),
			["working", "read"],
		);
		assert.match(text(await manage("inspect", { name: "scout" })), /Latest: read private-file-name/);
		process.emit("SIGCONT");
		assert.deepEqual(
			records().map((record) => record.msg),
			["working", "read", "read"],
		);
	} finally {
		continueTool.resolve();
	}
	await gate.entered;
	await finish(session, parent, gate.release);
	assert.match(text(await manage("inspect", { name: "scout" })), /Latest: Done\./);
	assert.deepEqual(records()[0], {
		state: "working",
		id: "subagents/scout",
		app: "pi-subagents",
		title: "scout",
		msg: "working",
	});
	assert.deepEqual(records().at(-1), { state: "clear", id: "subagents/scout" });
});

for (const gate of ["non-TTY", "RPC", "TERM=dumb", "PI_PROGRAM_STATUS=0"] as const) {
	test(`OSC 7501 stays silent with ${gate}`, async (t) => {
		const records = capture(t, gate !== "non-TTY");
		const { spawn, worker } = await setup(t, {
			mode: gate === "RPC" ? "rpc" : "tui",
			env: gate.includes("=") ? Object.fromEntries([gate.split("=")]) : {},
		});
		const response = heldResponse("Done.");
		worker.setResponses([response.respond]);
		assert.equal((await spawn({ task: "Work." })).isError, false);
		await response.entered;
		assert.deepEqual(records(), []);
	});
}

test("OSC 7501 clears the child namespace when the parent shuts down", async (t) => {
	const records = capture(t, true);
	const { close, spawn, worker } = await setup(t, { mode: "tui" });
	const response = heldResponse("Done.");
	worker.setResponses([response.respond]);
	assert.equal((await spawn({ task: "Work." })).isError, false);
	await response.entered;
	await close();
	assert.equal(records()[0]?.state, "working");
	assert.deepEqual(records().at(-1), { state: "clear", id: "subagents" });
});

interface SharedTerminal {
	terminal: Pick<Terminal, "setProgramStatus">;
	original: Terminal["setProgramStatus"];
	received: ProgramStatus[];
}

async function mountRoot(
	t: TestContext,
	options: { mode?: "tui" | "rpc"; env?: Record<string, string>; shared?: SharedTerminal } = {},
) {
	const received = options.shared?.received ?? [];
	const original =
		options.shared?.original ??
		((status: ProgramStatus): void => {
			received.push({ ...status });
		});
	const terminal: Pick<Terminal, "setProgramStatus"> = options.shared?.terminal ?? { setProgramStatus: original };
	const tui = { terminal, requestRender: () => {} } as unknown as TUI;
	const ui: Partial<ExtensionUIContext> = {
		setWidget: (_key: string, factory?: string[] | ((uiTui: TUI, theme: Theme) => Component)) => {
			if (typeof factory === "function") factory(tui, {} as Theme);
		},
	};
	const app = await setup(t, { mode: options.mode ?? "tui", env: options.env, ui });
	return { ...app, terminal, original, received };
}

test("OSC 7501 root status stays working while workers run, keeps blocked/error, and stays chattable", async (t) => {
	const { session, parent, worker, spawn, terminal, received } = await mountRoot(t);
	terminal.setProgramStatus({ state: "working", app: "pi", message: "main" });
	const gate = heldResponse("Done.");
	worker.setResponses([gate.respond]);
	assert.equal((await spawn({ name: "scout", task: "Work." })).isError, false);
	await gate.entered;

	terminal.setProgramStatus({ state: "done", app: "pi", message: "main" });
	terminal.setProgramStatus({ state: "idle", app: "pi" });
	assert.deepEqual(received, [
		{ state: "working", app: "pi", message: "main" },
		{ state: "working", app: "pi" },
	]);

	assert.equal(session.isIdle, true);
	parent.appendResponses([fauxAssistantMessage("Still responsive.")]);
	await session.prompt("Chat while worker runs");
	assert.equal(session.isIdle, true);

	terminal.setProgramStatus({ state: "blocked", kind: "permission", message: "Allow?", app: "pi" });
	assert.deepEqual(received.at(-1), { state: "blocked", kind: "permission", message: "Allow?", app: "pi" });
	terminal.setProgramStatus({ state: "error", message: "Rate limit", app: "pi" });
	assert.deepEqual(received.at(-1), { state: "error", message: "Rate limit", app: "pi" });
	terminal.setProgramStatus({ state: "done", app: "pi", message: "main" });
	assert.deepEqual(received.at(-1), { state: "working", app: "pi", message: "main" });

	const unsubscribe = session.subscribe((event) => {
		if (event.type === "agent_start") terminal.setProgramStatus({ state: "working", app: "pi", message: "main" });
		if (event.type === "agent_settled") terminal.setProgramStatus({ state: "done", app: "pi", message: "main" });
	});
	t.after(unsubscribe);
	const beforeFinish = received.length;
	await finish(session, parent, gate.release);
	assert.deepEqual(received.slice(beforeFinish), [{ state: "done", app: "pi", message: "main" }]);
});

test("OSC 7501 root status restores after grace when workers stop without waking the parent", async (t) => {
	const { session, worker, spawn, terminal, received } = await mountRoot(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const gate = heldResponse("Done.");
	worker.setResponses([gate.respond]);
	assert.equal((await spawn({ name: "scout", task: "Work." })).isError, false);
	await gate.entered;

	terminal.setProgramStatus({ state: "done", app: "pi", message: "main" });
	assert.equal(received.at(-1)?.state, "working");

	await session.prompt("/subagents off");
	t.mock.timers.tick(99);
	assert.equal(received.at(-1)?.state, "working");
	t.mock.timers.tick(1);
	assert.deepEqual(received.at(-1), { state: "done", app: "pi", message: "main" });
});

test("OSC 7501 root status cleans up on shutdown, preserves errors on reload, and skips RPC/disabled", async (t) => {
	const first = await mountRoot(t);
	assert.notEqual(first.terminal.setProgramStatus, first.original);
	const gate = heldResponse("Done.");
	first.worker.setResponses([gate.respond]);
	assert.equal((await first.spawn({ name: "scout", task: "Work." })).isError, false);
	await gate.entered;
	first.terminal.setProgramStatus({ state: "done", app: "pi", message: "main" });
	assert.equal(first.received.at(-1)?.state, "working");

	await first.close();
	assert.equal(first.terminal.setProgramStatus, first.original);
	assert.deepEqual(first.received.at(-1), { state: "done", app: "pi", message: "main" });

	const beforeReload = await mountRoot(t);
	beforeReload.terminal.setProgramStatus({ state: "error", message: "Boom", app: "pi" });
	await beforeReload.close();
	const reloaded = await mountRoot(t, {
		shared: { terminal: beforeReload.terminal, original: beforeReload.original, received: beforeReload.received },
	});
	await reloaded.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
	const next = heldResponse("Done.");
	reloaded.worker.setResponses([next.respond]);
	assert.equal((await reloaded.spawn({ name: "scout", task: "Work." })).isError, false);
	await next.entered;
	assert.ok(reloaded.received.length > 0);
	assert.ok(reloaded.received.every((status) => status.state === "error" && status.message === "Boom"));

	for (const gateMode of ["RPC", "PI_PROGRAM_STATUS=0"] as const) {
		const skipped = await mountRoot(t, {
			mode: gateMode === "RPC" ? "rpc" : "tui",
			env: gateMode === "PI_PROGRAM_STATUS=0" ? { PI_PROGRAM_STATUS: "0" } : {},
		});
		assert.equal(skipped.terminal.setProgramStatus, skipped.original);
	}
});
