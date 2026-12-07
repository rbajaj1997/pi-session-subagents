import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { finish, heldResponse, reports, setup } from "./helpers/pi";

test("model-visible task and error text are bounded without losing the report card data", async (t) => {
	const { session, parent, worker, spawn } = await setup(t);
	const task = "t".repeat(1_001);
	const error = "e".repeat(2_001);
	const gate = heldResponse("");
	worker.setResponses([
		async (context, options) => {
			await gate.respond(context, options);
			return fauxAssistantMessage("", { stopReason: "error", errorMessage: error });
		},
	]);
	assert.equal((await spawn({ name: "scout", task })).isError, false);
	await gate.entered;
	const report = await finish(session, parent, gate.release);
	const payload = JSON.parse(report.content) as { task: string; error: string };
	assert.equal(payload.task, `${"t".repeat(997)}...`);
	assert.equal(payload.error, `${"e".repeat(1997)}...`);
	const card = report.details as { task: string; error: string };
	assert.equal(card.task, task);
	assert.equal(card.error, error);
});

for (const mode of ["tui", "rpc"] as const) {
	test(`${mode}: clearing unread reports on abort only replays them in TUI mode, without waking the parent`, async (t) => {
		const delivered = Promise.withResolvers<void>();
		const { session, parent, worker, spawn } = await setup(t, {
			mode,
			ui: {
				notify: (message) => {
					if (message === "scout completed") delivered.resolve();
				},
			},
		});
		const work = heldResponse("Found it behind the book.");
		worker.setResponses([work.respond]);
		assert.equal((await spawn({ name: "scout", task: "Find my bookmark." })).isError, false);
		await work.entered;
		const busy = heldResponse("Interrupted.");
		parent.appendResponses([busy.respond]);
		const turn = session.prompt("Keep the parent busy.");
		await busy.entered;
		work.release();
		await delivered.promise;
		const calls = parent.state.callCount;
		session.clearQueue();
		await session.abort();
		await turn;
		assert.equal(parent.state.callCount, calls);
		assert.equal(reports(session).length, 0);
		parent.appendResponses([fauxAssistantMessage("Continuing now."), fauxAssistantMessage("Still here.")]);
		await session.prompt("Continue.");
		await session.prompt("One more turn.");
		assert.equal(reports(session).length, mode === "tui" ? 1 : 0);
		if (mode === "tui") assert.equal(reports(session)[0]?.payload.result, "Found it behind the book.");
	});
}

test("abort replays only the unread report when a worker name is reused", async (t) => {
	let delivered = Promise.withResolvers<void>();
	const { session, parent, worker, spawn, manage } = await setup(t, {
		mode: "tui",
		ui: {
			notify: (message) => {
				if (message === "scout completed") delivered.resolve();
			},
		},
	});
	const work = heldResponse("The report was delivered.");
	worker.setResponses([work.respond]);
	assert.equal((await spawn({ name: "scout", task: "Finish." })).isError, false);
	await work.entered;
	const first = heldResponse("Busy during the report.");
	parent.appendResponses([first.respond, fauxAssistantMessage("Read the queued report.")]);
	const firstTurn = session.prompt("Work while the scout runs.");
	await first.entered;
	work.release();
	await delivered.promise;
	first.release();
	await firstTurn;
	assert.equal(reports(session).length, 1);
	assert.equal((await manage("stop", { name: "scout" })).isError, false);
	delivered = Promise.withResolvers<void>();
	const replacement = heldResponse("Report from the replacement.");
	worker.setResponses([replacement.respond]);
	assert.equal((await spawn({ name: "scout", task: "Start over." })).isError, false);
	await replacement.entered;
	const busy = heldResponse("A later turn.");
	parent.appendResponses([busy.respond]);
	const turn = session.prompt("Start another turn.");
	await busy.entered;
	replacement.release();
	await delivered.promise;
	session.clearQueue();
	await session.abort();
	await turn;
	parent.appendResponses([fauxAssistantMessage("Continuing.")]);
	await session.prompt("Continue.");
	assert.deepEqual(
		reports(session).map(({ payload }) => payload.result),
		["The report was delivered.", "Report from the replacement."],
	);
});

test("the expanded report card renders all result lines and links to its session", async (t) => {
	initTheme("dark", false);
	const { session, parent, worker, spawn } = await setup(t);
	const work = heldResponse(`${"intro ".repeat(20)}\n\n**Final finding.**`);
	worker.setResponses([work.respond]);
	assert.equal((await spawn({ name: "scout", task: "Review the note." })).isError, false);
	await work.entered;
	const report = await finish(session, parent, work.release);
	const renderer = session.extensionRunner.getMessageRenderer(report.customType);
	assert.ok(renderer);
	const theme = session.extensionRunner.getUIContext().theme;
	const render = (expanded: boolean) => {
		const card = renderer(report, { expanded, outputPad: 0, keyHint: () => "", keyText: () => "" }, theme);
		assert.ok(card);
		return stripVTControlCharacters(card.render(80).join("\n"));
	};
	assert.doesNotMatch(render(false), /Final finding/);
	const full = render(true);
	assert.match(full, /scout completed/);
	assert.match(full, /Final finding\./);
	assert.match(full, /Session: pi --session/);
});
