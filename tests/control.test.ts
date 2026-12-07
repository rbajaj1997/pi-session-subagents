import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { heldResponse, nextEvent, reports, setup, text } from "./helpers/pi";

test("wait reports progress, times out without stopping workers, and can wait again for their reports", async (t) => {
	const { session, worker, spawn, manage } = await setup(t);
	const gate = heldResponse("It is on the top shelf.");
	worker.setResponses([gate.respond]);
	assert.equal((await spawn({ name: "scout", task: "Look for the tea." })).isError, false);
	await gate.entered;
	const short = await manage("wait", { names: ["scout"], timeoutMs: 5 });
	assert.match(text(short), /Still running: scout/);
	assert.match(text(await manage("list")), /scout \[running/);
	const progress = nextEvent(session, "tool_execution_update", (event) => event.toolName === "manage_subagents");
	const waiting = manage("wait", { names: ["scout"] });
	assert.match(text((await progress).partialResult), /Waiting on 1 subagent\(s\): scout/);
	gate.release();
	assert.match(text(await waiting), /All awaited subagents have finished/);
	assert.equal(reports(session).length, 1);
	assert.equal(reports(session)[0]?.payload.result, "It is on the top shelf.");
});

test("aborting a parent wait leaves the worker running, and stop removes it without reporting", async (t) => {
	const { session, parent, worker, install, spawn, manage } = await setup(t);
	const gate = heldResponse("Should not report.");
	const shutdown = Promise.withResolvers<string>();
	install((pi) => {
		pi.on("session_shutdown", (event) => {
			shutdown.resolve(event.reason);
		});
	});
	worker.setResponses([gate.respond]);
	assert.equal((await spawn({ name: "scout", task: "Hold this task." })).isError, false);
	await gate.entered;
	const progress = nextEvent(session, "tool_execution_update", (event) => event.toolName === "manage_subagents");
	const waiting = manage("wait");
	await progress;
	await session.abort();
	await waiting;
	parent.setResponses([]);
	assert.match(text(await manage("list")), /scout \[running/);
	assert.match(text(await manage("stop", { name: "scout" })), /removed scout/);
	assert.equal(await shutdown.promise, "quit");
	assert.equal((await manage("stop", { name: "scout" })).isError, true);
	assert.match(text(await manage("list")), /No subagents/);
	assert.equal(reports(session).length, 0);
});

test("off stops workers during a wait, and on or a request restores only the delegation tools", async (t) => {
	const { session, parent, worker, spawn, manage } = await setup(t);
	const gate = heldResponse("Should not report.");
	worker.setResponses([gate.respond]);
	assert.equal((await spawn({ name: "scout", task: "Hold this task." })).isError, false);
	await gate.entered;
	const progress = nextEvent(session, "tool_execution_update", (event) => event.toolName === "manage_subagents");
	const waiting = manage("wait");
	await progress;
	await session.prompt("/subagents OFF");
	assert.match(text(await waiting), /All awaited subagents have finished/);
	assert.deepEqual(session.getActiveToolNames(), ["read"]);
	assert.equal(reports(session).length, 0);
	const calls = parent.state.callCount;
	await session.prompt("/subagents   ");
	assert.deepEqual(session.getActiveToolNames(), ["read"]);
	await session.prompt("/subagents on");
	assert.deepEqual(session.getActiveToolNames().toSorted(), ["manage_subagents", "read", "spawn_subagent"]);
	assert.equal(parent.state.callCount, calls);
	await session.prompt("/subagents off");
	const settled = nextEvent(session, "agent_settled");
	parent.appendResponses([fauxAssistantMessage("Ready.")]);
	await session.prompt("/subagents   Create a new scout.   ");
	await settled;
	const user = session.messages.findLast((message) => message.role === "user");
	assert.deepEqual(user?.content, [{ type: "text", text: "Create a new scout." }]);
	assert.deepEqual(session.getActiveToolNames().toSorted(), ["manage_subagents", "read", "spawn_subagent"]);
	assert.match(text(await manage("list")), /No subagents/);
});

test("an in-flight spawn canceled by the parent never starts or leaves a worker behind", async (t) => {
	const { session, parent, worker, install, spawn, manage } = await setup(t);
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const shutdown = Promise.withResolvers<void>();
	install((pi) => {
		pi.on("session_start", async () => {
			entered.resolve();
			await resume.promise;
		});
		pi.on("session_shutdown", () => {
			shutdown.resolve();
		});
	});
	const spawning = spawn({ task: "Do not start this." });
	await entered.promise;
	const aborting = session.abort();
	resume.resolve();
	await aborting;
	assert.equal((await spawning).isError, true);
	await shutdown.promise;
	parent.setResponses([]);
	assert.match(text(await manage("list")), /No subagents/);
	assert.equal(worker.state.callCount, 0);
	assert.equal(reports(session).length, 0);
});

test("parent shutdown aborts every running worker and sends no report", async (t) => {
	const { session, worker, install, spawn, close } = await setup(t);
	const closed: string[] = [];
	install((pi) => {
		pi.on("session_shutdown", (_, ctx) => {
			closed.push(ctx.sessionManager.getSessionFile() ?? "missing");
		});
	});
	const first = heldResponse("Should not report.");
	const second = heldResponse("Should not report.");
	worker.setResponses([first.respond, second.respond]);
	assert.equal((await spawn({ task: "Hold the first task." })).isError, false);
	assert.equal((await spawn({ task: "Hold the second task." })).isError, false);
	await Promise.all([first.entered, second.entered]);
	await close();
	assert.equal(closed.length, 2);
	assert.equal(new Set(closed).size, 2);
	assert.equal(reports(session).length, 0);
});

test("on repairs a partial loadout, and a command request waits for the current turn before sending", async (t) => {
	const { session, parent } = await setup(t);
	session.setActiveToolsByName(["read", "spawn_subagent"]);
	await session.prompt("/subagents on");
	assert.deepEqual(session.getActiveToolNames().toSorted(), ["manage_subagents", "read", "spawn_subagent"]);
	assert.equal(parent.state.callCount, 0);
	await session.prompt("/subagents off");
	const busy = heldResponse("First request done.");
	const next = heldResponse("Second request done.");
	parent.setResponses([busy.respond, next.respond]);
	const turn = session.prompt("First request.");
	await busy.entered;
	const forwardingError = Promise.withResolvers<string>();
	const unsubscribe = session.extensionRunner.onError(({ error, event }) => {
		if (event === "send_user_message") forwardingError.resolve(error);
	});
	t.after(unsubscribe);
	const command = session.prompt("/subagents Second request.");
	assert.deepEqual(session.getActiveToolNames(), ["read"]);
	assert.equal(parent.state.callCount, 1);
	busy.release();
	const forwarded = await Promise.race([
		next.entered.then((request) => ({ transcript: JSON.stringify(request.messages), error: undefined })),
		forwardingError.promise.then((error) => ({ transcript: "", error })),
	]);
	assert.equal(forwarded.error, undefined, "The command should forward the request after the parent turn");
	assert.match(forwarded.transcript, /Second request\./);
	assert.deepEqual(session.getActiveToolNames().toSorted(), ["manage_subagents", "read", "spawn_subagent"]);
	next.release();
	await Promise.all([turn, command]);
	await session.waitForIdle();
});
