import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { finish, heldResponse, nextEvent, setup, text } from "./helpers/pi";

test("a real worker reports once, wakes the parent, and leaves a reopenable conversation", async (t) => {
	const { session, parent, worker, spawn, manage } = await setup(t);
	const gate = heldResponse("I found the blue notebook.");
	worker.setResponses([gate.respond]);
	const started = await spawn({ name: "Search Team", task: "  Find the notebook.  ", tools: [] });
	assert.equal(started.isError, false, text(started));
	assert.match(text(started), /Spawned search-team .*and started: Find the notebook\./);
	const request = await gate.entered;
	assert.match(JSON.stringify(request.messages), /Find the notebook\./);
	assert.deepEqual(getCurrentTools(request.messages), []);
	assert.match(text(await manage("list")), /search-team \[running/);
	const received = Promise.withResolvers<string>();
	parent.appendResponses([
		(context) => {
			received.resolve(JSON.stringify(context.messages));
			return fauxAssistantMessage("Report read.");
		},
	]);
	gate.release();
	assert.match(await received.promise, /I found the blue notebook\./);
	await session.waitForIdle();
	const reports = session.messages.filter((m) => m.role === "custom" && m.customType === "subagent-report");
	assert.equal(reports.length, 1);
	const report = reports[0];
	assert.ok(report?.role === "custom" && typeof report.content === "string");
	const content: { status: string; result: string; sessionPath: string } = JSON.parse(report.content);
	assert.equal(content.status, "done");
	assert.equal(content.result, "I found the blue notebook.");
	await access(content.sessionPath);
	const reopened = SessionManager.open(content.sessionPath);
	assert.match(JSON.stringify(reopened.getBranch()), /I found the blue notebook\./);
	assert.equal(reopened.getHeader()?.parentSession, session.sessionManager.getSessionFile());
});

for (const [host, env] of [
	["Orca chat", { ORCA_STRUCTURED_SESSION: "1" }],
	["an Orca terminal", { ORCA_PANE_KEY: "pane-1" }],
	["T3 Code chat", { T3CODE_THREAD_ID: "thread-1" }],
	["a T3 Code terminal", { TERM_PROGRAM: "t3code" }],
] as const) {
	test(`inside ${host}, the extension adds no tools, commands, or skill`, async (t) => {
		const { session } = await setup(t, { tools: null, env });
		const names = session.getAllTools().map((tool) => tool.name);
		assert.ok(!names.includes("spawn_subagent") && !names.includes("manage_subagents"));
		assert.deepEqual(
			session.extensionRunner.getRegisteredCommands().filter((command) => command.name.startsWith("subagents")),
			[],
		);
		assert.doesNotMatch(session.systemPrompt, /subagents\/SKILL\.md/);
	});
}

test("delegation is available by default, and named idle workers make no model calls or session files", async (t) => {
	const { session, worker, spawn, manage } = await setup(t, { tools: null });
	const enabled = session.getActiveToolNames();
	assert.ok(enabled.includes("spawn_subagent") && enabled.includes("manage_subagents"));
	const commands = session.extensionRunner.getRegisteredCommands().map((command) => command.name);
	assert.ok(commands.includes("subagents") && commands.includes("subagents:inspect"));
	assert.match(session.systemPrompt, /subagents\/SKILL\.md/);
	assert.match(text(await spawn({ name: "QA Team" })), /Spawned qa-team .*idle and ready/);
	assert.match(text(await spawn({ name: "QA Team" })), /Spawned qa-team-2 .*idle and ready/);
	const inspection = text(await manage("inspect", { name: "QA_TEAM", includeResult: true }));
	assert.match(inspection, /Name: qa-team\nStatus: idle\nRun: \(none yet\)/);
	const path = inspection.match(/^Session file: (.+)$/m)?.[1];
	assert.ok(path);
	await assert.rejects(access(path), { code: "ENOENT" });
	assert.match(inspection, /Result characters 0 to 0 of 0:/);
	assert.equal(worker.state.callCount, 0);
	assert.equal(
		session.messages.filter((message) => message.role === "custom" && message.customType === "subagent-report")
			.length,
		0,
	);
});

test("an instruction still being accepted when the worker settles is included before its report", async (t) => {
	const { session, parent, worker, install, spawn, manage } = await setup(t);
	const first = heldResponse("Initial answer.");
	const inputReceived = Promise.withResolvers<void>();
	const releaseInput = Promise.withResolvers<void>();
	const settled = Promise.withResolvers<void>();
	install((pi) => {
		pi.on("input", async (event) => {
			if (event.text !== "Check the second drawer too.") return;
			inputReceived.resolve();
			await releaseInput.promise;
		});
		pi.on("agent_settled", () => {
			settled.resolve();
		});
	});
	const second = heldResponse("The second drawer was empty.");
	worker.setResponses([first.respond, second.respond]);
	assert.equal((await spawn({ name: "scout", task: "Check the first drawer." })).isError, false);
	await first.entered;
	const steering = manage("message", { name: "scout", message: "Check the second drawer too." });
	try {
		await inputReceived.promise;
		first.release();
		await settled.promise;
	} finally {
		releaseInput.resolve();
	}
	assert.match(text(await steering), /Steered scout/);
	const request = await second.entered;
	assert.match(JSON.stringify(request.messages), /Check the second drawer too\./);
	assert.ok(
		!session.messages.some((message) => message.role === "custom" && message.customType === "subagent-report"),
	);
	const delivered = Promise.withResolvers<void>();
	parent.appendResponses([
		() => {
			delivered.resolve();
			return fauxAssistantMessage("Report read.");
		},
	]);
	second.release();
	await delivered.promise;
	await session.waitForIdle();
	const reports = session.messages.filter(
		(message) => message.role === "custom" && message.customType === "subagent-report",
	);
	assert.equal(reports.length, 1);
	assert.match(JSON.stringify(reports), /The second drawer was empty\./);
});

test("follow-ups keep the transcript, replace the result, and never accept an older run ID", async (t) => {
	const { session, parent, worker, spawn, manage } = await setup(t);
	assert.equal((await spawn({ name: "scout" })).isError, false);
	const first = heldResponse("Original findings.");
	worker.setResponses([first.respond]);
	assert.match(text(await manage("message", { name: "scout", message: "Check the top shelf." })), /Started scout/);
	await first.entered;
	const initial = (await finish(session, parent, first.release)).payload;
	const second = heldResponse("New findings.");
	worker.setResponses([second.respond]);
	assert.match(
		text(await manage("message", { name: "scout", message: "Check the bottom shelf too." })),
		/Started scout/,
	);
	const request = await second.entered;
	assert.match(JSON.stringify(request.messages), /Original findings\./);
	assert.match(text(await manage("inspect", { name: "scout", includeResult: true })), /\(no result\)$/);
	const followUp = (await finish(session, parent, second.release)).payload;
	assert.equal(followUp.result, "New findings.");
	assert.equal(followUp.sessionPath, initial.sessionPath);
	assert.notEqual(followUp.runId, initial.runId);
	const oldResult = () => manage("inspect", { name: "scout", includeResult: true, runId: initial.runId });
	assert.equal((await oldResult()).isError, true);
	assert.match(
		text(await manage("inspect", { name: "scout", includeResult: true, runId: followUp.runId })),
		/New findings\.$/,
	);
	assert.equal((await manage("stop", { name: "scout" })).isError, false);
	assert.equal((await spawn({ name: "scout" })).isError, false);
	const replacement = heldResponse("Replacement findings.");
	worker.setResponses([replacement.respond]);
	assert.equal((await manage("message", { name: "scout", message: "Start over." })).isError, false);
	await replacement.entered;
	const latest = (await finish(session, parent, replacement.release)).payload;
	assert.notEqual(latest.sessionPath, initial.sessionPath);
	assert.equal((await oldResult()).isError, true);
});

test("worker extensions can consume steering, and extension commands work only when starting an assignment", async (t) => {
	const { session, parent, worker, install, spawn, manage } = await setup(t);
	let commandRuns = 0;
	install((pi) => {
		pi.registerCommand("worker-command", {
			handler: async () => {
				commandRuns++;
			},
		});
		pi.on("input", (event) => (event.text === "consume this" ? { action: "handled" } : undefined));
	});
	const gate = heldResponse("Task complete.");
	worker.setResponses([gate.respond]);
	assert.equal((await spawn({ name: "scout", task: "Work." })).isError, false);
	await gate.entered;
	assert.match(
		text(await manage("message", { name: "scout", message: "consume this" })),
		/handler .*consumed the message/,
	);
	assert.equal((await manage("message", { name: "scout", message: "/worker-command" })).isError, true);
	assert.equal(commandRuns, 0);
	await finish(session, parent, gate.release);
	const settled = nextEvent(
		session,
		"message_end",
		(event) => event.message.role === "custom" && event.message.customType === "subagent-report",
	);
	assert.equal((await manage("message", { name: "scout", message: "/worker-command" })).isError, false);
	await settled;
	assert.equal(commandRuns, 1);
	assert.equal(worker.state.callCount, 1);
});

test("a task deadline drops unread steering and the worker accepts another assignment", async (t) => {
	const { session, parent, worker, spawn, manage } = await setup(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const gate = heldResponse("Unfinished answer.");
	worker.setResponses([gate.respond]);
	assert.equal((await spawn({ name: "scout", task: "Take a long time.", timeoutMs: 500 })).isError, false);
	await gate.entered;
	assert.match(text(await manage("message", { name: "scout", message: "Do not read this." })), /Steered scout/);
	t.mock.timers.tick(499);
	assert.match(text(await manage("list")), /scout \[running/);
	const failure = await finish(session, parent, () => t.mock.timers.tick(1));
	assert.equal(failure.payload.status, "error");
	assert.match(failure.payload.error ?? "", /Timed out after 0\.5s/);
	const next = heldResponse("Recovered.");
	worker.setResponses([next.respond]);
	assert.equal((await manage("message", { name: "scout", message: "Start again." })).isError, false);
	assert.doesNotMatch(JSON.stringify((await next.entered).messages), /Do not read this\./);
	const recovered = await finish(session, parent, next.release);
	assert.equal(recovered.payload.status, "done");
	assert.equal(recovered.payload.result, "Recovered.");
});

for (const stopReason of ["error", "aborted"] as const) {
	test(`a provider ${stopReason} reports its error and any partial answer`, async (t) => {
		const { session, parent, worker, spawn, manage } = await setup(t);
		const gate = heldResponse("Partial answer.");
		worker.setResponses([
			async (context, options) => {
				await gate.respond(context, options);
				return fauxAssistantMessage("Partial answer.", { stopReason, errorMessage: "A permanent failure." });
			},
		]);
		assert.equal((await spawn({ name: "scout", task: "Try the model." })).isError, false);
		await gate.entered;
		const report = await finish(session, parent, gate.release);
		assert.equal(report.payload.status, "error");
		assert.equal(report.payload.error, "A permanent failure.");
		assert.equal(report.payload.result, "Partial answer.");
		assert.match(text(await manage("inspect", { name: "scout" })), /Latest: A permanent failure\./);
	});
}

test("a task ending in a tool-only turn reports the last text it wrote and the latest run's counts", async (t) => {
	const { session, parent, worker, install, spawn, manage } = await setup(t, {
		tools: ["read", "spawn_subagent", "manage_subagents", "finish_task"],
		parentFactory: (pi) => {
			pi.registerTool({
				name: "finish_task",
				label: "Finish task",
				description: "Finish the assignment.",
				parameters: { type: "object", properties: {} },
				async execute() {
					return { content: [{ type: "text", text: "Closed." }], details: {}, terminate: true };
				},
			});
		},
	});
	install((pi) => {
		pi.registerTool({
			name: "finish_task",
			label: "Finish task",
			description: "Finish the assignment.",
			parameters: { type: "object", properties: {} },
			async execute() {
				return { content: [{ type: "text", text: "Closed." }], details: {}, terminate: true };
			},
		});
	});
	const first = heldResponse("Previous report.");
	worker.setResponses([first.respond]);
	assert.equal((await spawn({ name: "scout", task: "Start." })).isError, false);
	await first.entered;
	await finish(session, parent, first.release);
	const final = heldResponse("");
	worker.setResponses([
		fauxAssistantMessage([
			{ type: "text", text: "Summary of findings." },
			fauxToolCall("read", { path: "missing-file" }),
		]),
		async (context, options) => {
			await final.respond(context, options);
			return fauxAssistantMessage([fauxToolCall("finish_task", {})]);
		},
	]);
	assert.equal((await manage("message", { name: "scout", message: "Summarize, then finish." })).isError, false);
	await final.entered;
	const report = await finish(session, parent, final.release);
	assert.equal(report.payload.result, "Summary of findings.");
	assert.match(
		text(await manage("inspect", { name: "scout" })),
		/Latest: Summary of findings\.\nTurns: 2\nTool uses: 2/,
	);
});
