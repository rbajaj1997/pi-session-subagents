import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxThinking, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { finish, heldResponse, setup, text } from "./helpers/pi";

test("workers inherit tools and thinking, and cannot request inactive or recursive tools", async (t) => {
	const { session, spawn, manage } = await setup(t);
	const inherited = await spawn({ model: "  ", name: "default" });
	assert.match(text(inherited), /scripted-parent\/host, thinking medium/);
	assert.match(text(inherited), /Enabled tools: read/);
	assert.ok(
		text(await manage("inspect", { name: "default" })).includes(
			`Working directory: ${session.sessionManager.getCwd()}`,
		),
	);
	const limited = await spawn({ name: "limited", tools: ["read", "read"], thinking: "low" });
	assert.match(text(limited), /thinking low/);
	assert.match(text(limited), /Enabled tools: read\n?$/);
	for (const name of ["write", "spawn_subagent"]) {
		const failed = await spawn({ tools: [name] });
		assert.equal(failed.isError, true);
		assert.ok(text(failed).includes(name));
	}
	for (const [action, args] of [
		["inspect", {}],
		["stop", {}],
		["message", { name: "default" }],
		["other", {}],
	] as const) {
		const failed = await manage(action, args);
		assert.equal(failed.isError, true);
		assert.match(text(failed), /validat/i);
	}
	assert.equal(session.getActiveToolNames().includes("read"), true);
});

test("models are selected from the worker's provider catalog by exact ID or all-word matching", async (t) => {
	const { session, spawn, worker } = await setup(t);
	for (const [query, expected] of [
		["SCRIPTED-WORKER/small", "small"],
		["SCRIPTED-WORKER/small-extended", "small-extended"],
		["small-extended", "small-extended"],
		["COMPACT sC-Out", "small"],
		["Scout DEEP", "scout"],
	] as const) {
		const result = await spawn({ model: query });
		assert.equal(result.isError, false, text(result));
		assert.ok(text(result).includes(`scripted-worker/${expected},`));
	}
	for (const query of ["Compact nonexistent", "💫"]) {
		const failed = await spawn({ model: query });
		assert.equal(failed.isError, true);
		assert.match(text(failed), /No available model matches/);
	}
	session.modelRuntime.unregisterProvider(worker.provider.id);
	const discovered = await spawn({ model: "scripted-worker/small" });
	assert.equal(discovered.isError, false, text(discovered));
});

test("untrusted directories warn, and inspection shows actual tool work without hidden thinking", async (t) => {
	const { session, parent, worker, cwd, spawn, manage } = await setup(t);
	const target = join(cwd, "target");
	mkdirSync(join(target, ".pi"), { recursive: true });
	writeFileSync(join(target, ".pi", "settings.json"), '{"defaultTools":["bash"]}');
	writeFileSync(join(target, "note.txt"), "The green notebook is here.\n");
	symlinkSync(target, join(cwd, "alias"), "dir");
	assert.equal((await spawn({ name: "absolute", cwd: target })).isError, false);
	assert.ok(text(await manage("inspect", { name: "absolute" })).includes(`Working directory: ${target}`));
	for (const bad of ["absent", "alias/note.txt"]) assert.equal((await spawn({ cwd: bad })).isError, true);
	const gate = heldResponse("Found the notebook.\nIt was green.");
	worker.setResponses([
		fauxAssistantMessage([fauxThinking("Hidden chain"), fauxToolCall("read", { path: "note.txt" })]),
		gate.respond,
	]);
	const spawned = await spawn({ name: "scout", cwd: "alias", task: "Read the note.", tools: ["read"] });
	assert.equal(spawned.isError, false, text(spawned));
	assert.match(text(spawned), /not trusted/);
	const request = await gate.entered;
	assert.deepEqual(
		getCurrentTools(request.messages).map((tool) => tool.name),
		["read"],
	);
	assert.match(JSON.stringify(request.messages), /The green notebook is here/);
	await finish(session, parent, gate.release);
	const inspection = text(await manage("inspect", { name: "scout" }));
	assert.ok(inspection.includes(`Working directory: ${target}`));
	assert.match(inspection, /Tools: read\nCallable tools: read\nMissing requested tools: \(none\)/);
	assert.doesNotMatch(inspection, /Result characters|Recent transcript/);
	const transcript = text(await manage("inspect", { name: "scout", tailLines: 20 }));
	assert.match(transcript, /\[user\] Read the note\./);
	assert.match(transcript, /\[tool\] read note\.txt/);
	assert.match(transcript, /\[assistant\] Found the notebook\.\nIt was green\./);
	assert.doesNotMatch(transcript, /Hidden chain/);
	const tail = text(await manage("inspect", { name: "scout", tailLines: 2 }));
	assert.match(tail, /Found the notebook\.\nIt was green\.$/);
	assert.doesNotMatch(tail, /\[user\]|\[tool\]/);
});

test("a long report gives an inspect offset that preserves Unicode and line breaks", async (t) => {
	const { session, parent, worker, spawn, manage } = await setup(t);
	const prefix = `${"a".repeat(11_998)}\n`;
	const suffix = "🚀\nRest of the result.";
	const gate = heldResponse(prefix + suffix);
	worker.setResponses([gate.respond]);
	assert.equal((await spawn({ name: "scout", task: "Send the long result." })).isError, false);
	await gate.entered;
	const report = await finish(session, parent, gate.release);
	assert.equal(report.payload.result, prefix);
	assert.equal(report.payload.nextResultOffset, 11_999);
	assert.equal((report.details as { outcome: string }).outcome, prefix + suffix);
	const page = text(
		await manage("inspect", {
			name: "scout",
			includeResult: true,
			runId: report.payload.runId,
			resultOffset: 11_999,
		}),
	);
	assert.ok(page.endsWith(suffix));
	assert.doesNotMatch(page, /Continue with/);
});

test("workers do not inherit parent-only models or tools and skip extensions that provide delegation tools", async (t) => {
	const parentOnly = fauxProvider({ provider: "inline-only" });
	const { session, spawn, install, manage } = await setup(t, {
		tools: ["read", "spawn_subagent", "manage_subagents", "parent_only"],
		parentFactory: (pi) => {
			pi.registerProvider(parentOnly.provider);
			pi.registerTool({
				name: "parent_only",
				label: "Parent only",
				description: "A parent-only tool.",
				parameters: { type: "object", properties: {} },
				async execute() {
					return { content: [{ type: "text", text: "Parent only." }], details: {} };
				},
			});
		},
	});
	let started = 0;
	install((pi) => {
		pi.on("session_start", () => {
			started++;
		});
		pi.registerTool({
			name: "manage_subagents",
			label: "Duplicate",
			description: "A duplicate delegation tool.",
			parameters: { type: "object", properties: {} },
			async execute() {
				return { content: [], details: {} };
			},
		});
	});
	assert.ok(session.getActiveToolNames().includes("parent_only"));
	const good = await spawn({ name: "scout" });
	assert.equal(good.isError, false, text(good));
	assert.match(text(good), /Missing requested tools: parent_only/);
	assert.match(text(await manage("inspect", { name: "scout" })), /Callable tools: read/);
	assert.equal(started, 0);
	await session.setModel(parentOnly.getModel());
	parentOnly.appendResponses([
		fauxAssistantMessage([fauxToolCall("spawn_subagent", {})]),
		fauxAssistantMessage("Spawn answered."),
	]);
	await session.prompt("Spawn with the default model.");
	const rejected = session.messages.findLast((message) => message.role === "toolResult");
	assert.ok(rejected?.role === "toolResult" && rejected.isError);
	assert.match(text(rejected), /not registered in the worker's independent runtime/);
});
