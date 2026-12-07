import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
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
