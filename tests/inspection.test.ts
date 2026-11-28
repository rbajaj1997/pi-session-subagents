import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { type TestContext, test } from "node:test";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { Roster } from "../src/roster";
import { subagentTools } from "../src/tools";
import { ControlledSession } from "./helpers/session";

async function setup(t: TestContext) {
	const session = new ControlledSession();
	const pi = {
		getActiveTools: () => ["read", "grep"],
		getThinkingLevel: () => "low",
		sendMessage: () => {},
	} satisfies Partial<ExtensionAPI>;
	const roster = new Roster(pi as unknown as ExtensionAPI, async () => ({
		session: session.asAgentSession(),
		modelLabel: "example/small",
		warnings: ["Untrusted project resources skipped"],
	}));
	t.after(() => roster.dispose());
	const ctx = { cwd: process.cwd(), mode: "print", hasUI: false, isIdle: () => true } as ExtensionContext;
	roster.attach(ctx);
	const worker = await roster.spawn({ name: "scout" }, ctx);
	const tools = subagentTools(roster);
	const manageTool = tools.find((tool) => tool.name === "manage_subagents");
	assert.ok(manageTool);
	const inspect = async (
		options: { tailLines?: number; includeResult?: boolean; runId?: number; resultOffset?: number } = {},
	) => {
		const result = await manageTool.execute(
			"inspection",
			{ request: { action: "inspect", name: "scout", ...options } },
			undefined,
			undefined,
			ctx as ExtensionToolContext,
		);
		const content = result.content[0];
		assert.equal(content.type, "text");
		return { text: content.text, details: result.details };
	};
	const finish = async (outcome: string) => {
		worker.start("Map the repository");
		session.assistant(outcome);
		const request = session.requests.at(-1);
		assert.ok(request);
		request.finish();
		await worker.settled();
	};
	return { worker, session, manageTool, inspect, finish, ctx };
}

test("inspection exposes actual capabilities and session location without including output by default", async (t) => {
	const { worker, inspect, finish } = await setup(t);
	await finish("Private result text");
	const { text, details } = await inspect();
	assert.deepEqual(details, {
		action: "inspect",
		name: "scout",
		status: "done",
		runId: worker.runId,
	});
	for (const line of [
		"Name: scout",
		"Status: done",
		"Model: example/small",
		"Thinking: low",
		`Working directory: ${realpathSync(process.cwd())}`,
		"Tools: read",
		"Callable tools: read, tool_search",
		"Missing requested tools: grep",
		"Warning: Untrusted project resources skipped",
		"Session file: /sessions/scout.jsonl",
	])
		assert.ok(text.split("\n").includes(line), `Missing inspection line: ${line}`);
	assert.doesNotMatch(text, /Result characters/);
});

test("result pages preserve Unicode and line breaks and can reconstruct the whole response", async (t) => {
	const { worker, inspect, finish } = await setup(t);
	const prefix = `${"a".repeat(11_998)}\n`;
	const suffix = "🚀\nRemaining findings";
	await finish(prefix + suffix);
	const first = await inspect({ includeResult: true, runId: worker.runId });
	assert.ok(first.text.includes(`Result characters 0 to 11999 of 12020:\n${prefix}`));
	assert.ok(
		first.text.endsWith(
			`Continue with manage_subagents request: { action: "inspect", name: "scout", includeResult: true, runId: ${worker.runId}, resultOffset: 11999 }.`,
		),
	);
	const second = await inspect({
		includeResult: true,
		runId: worker.runId,
		resultOffset: 11_999,
	});
	assert.ok(second.text.endsWith(`Result characters 11999 to 12020 of 12020:\n${suffix}`));
	assert.doesNotMatch(second.text, /Continue with/);
});

test("a result exactly one page long does not advertise an empty continuation", async (t) => {
	const { inspect, finish } = await setup(t);
	await finish("x".repeat(12_000));
	const { text } = await inspect({ includeResult: true });
	assert.ok(text.endsWith(`Result characters 0 to 12000 of 12000:\n${"x".repeat(12_000)}`));
	assert.doesNotMatch(text, /Continue with/);
});

test("offsets beyond the result return an empty final page", async (t) => {
	const { inspect, finish } = await setup(t);
	await finish("Short answer");
	const { text } = await inspect({
		includeResult: true,
		resultOffset: 1_000,
	});
	assert.ok(text.endsWith("Result characters 12 to 12 of 12:\n(no result)"));
	assert.doesNotMatch(text, /Continue with/);
});

test("inspection rejects a stale run id instead of returning a follow-up assignment's result", async (t) => {
	const { worker, inspect, finish } = await setup(t);
	await finish("First answer");
	const oldRunId = worker.runId;
	await finish("Second answer");
	await assert.rejects(inspect({ includeResult: true, runId: oldRunId }), Error);
	const { text } = await inspect({
		includeResult: true,
		runId: worker.runId,
	});
	assert.ok(text.endsWith("Second answer"));
});

test("an idle worker can be inspected before any assignment produces a result", async (t) => {
	const { inspect } = await setup(t);
	const { text } = await inspect({ includeResult: true });
	assert.match(text, /Status: idle/);
	assert.match(text, /Run: \(none yet\)/);
	assert.ok(text.endsWith("Result characters 0 to 0 of 0:\n(no result)"));
});

test("transcript tails include user text and tool work but exclude thinking", async (t) => {
	const { session, inspect, finish } = await setup(t);
	session.branch.push({
		type: "message",
		id: "user-1",
		message: {
			role: "user",
			timestamp: Date.now(),
			content: [{ type: "text", text: "Read the README" }],
		},
	});
	session.assistant("", {
		content: [
			{ type: "thinking", thinking: "Hidden reasoning" },
			{
				type: "toolCall",
				id: "read-1",
				name: "read",
				arguments: { path: "README.md" },
			},
		],
	});
	await finish("First line\nFinal line");
	const full = await inspect({ tailLines: 20 });
	assert.match(full.text, /\[user\] Read the README/);
	assert.match(full.text, /\[tool\] read README.md/);
	assert.match(full.text, /\[assistant\] First line\nFinal line/);
	assert.doesNotMatch(full.text, /Hidden reasoning/);
	const tail = await inspect({ tailLines: 2 });
	assert.match(tail.text, /\[assistant\] First line\nFinal line$/);
	assert.doesNotMatch(tail.text, /\[user\]|\[tool\]/);
});

test("manage_subagents schema validates per-action required fields", async (t) => {
	const { manageTool } = await setup(t);
	const validate = (args: Parameters<typeof validateToolArguments>[1]["arguments"]) =>
		validateToolArguments(
			{ name: manageTool.name, description: manageTool.description, parameters: manageTool.parameters },
			{ type: "toolCall", id: "1", name: manageTool.name, arguments: args },
		);

	assert.deepEqual(validate({ request: { action: "list" } }), { request: { action: "list" } });
	assert.deepEqual(validate({ request: { action: "inspect", name: "scout", includeResult: true } }), {
		request: { action: "inspect", name: "scout", includeResult: true },
	});
	assert.deepEqual(validate({ request: { action: "message", name: "scout", message: "Continue" } }), {
		request: { action: "message", name: "scout", message: "Continue" },
	});
	assert.deepEqual(validate({ request: { action: "wait", timeoutMs: 5000 } }), {
		request: { action: "wait", timeoutMs: 5000 },
	});
	assert.deepEqual(validate({ request: { action: "stop", name: "scout" } }), {
		request: { action: "stop", name: "scout" },
	});

	assert.throws(() => validate({ request: { action: "message", name: "scout" } }), /Validation failed/);
	assert.throws(() => validate({ request: { action: "message", message: "Hi" } }), /Validation failed/);
	assert.throws(() => validate({ request: { action: "inspect" } }), /Validation failed/);
	assert.throws(() => validate({ request: { action: "stop" } }), /Validation failed/);
	assert.throws(() => validate({ request: { action: "unknown" } }), /Validation failed/);
});

test("manage_subagents executes list, message, wait (with progress updates), and stop", async (t) => {
	const { session, manageTool, ctx } = await setup(t);
	const run = async (
		request: Record<string, unknown>,
		onUpdate?: (update: { content: { type: string; text?: string }[]; details: unknown }) => void,
	) => {
		const result = await manageTool.execute(
			"manage",
			{ request } as Parameters<typeof manageTool.execute>[1],
			undefined,
			onUpdate as Parameters<typeof manageTool.execute>[3],
			ctx as ExtensionToolContext,
		);
		const content = result.content[0];
		assert.equal(content.type, "text");
		return { text: content.text, details: result.details };
	};

	const listed = await run({ action: "list" });
	assert.match(listed.text, /scout \[idle/);
	assert.deepEqual(listed.details, { action: "list" });

	const started = await run({ action: "message", name: "scout", message: "Check tests" });
	assert.match(started.text, /Started scout: Check tests/);
	assert.deepEqual(started.details, { action: "message", name: "scout", mode: "start" });

	const updates: unknown[] = [];
	const waiting = run({ action: "wait", names: ["scout"] }, (update) => updates.push(update.details));
	session.assistant("Done");
	session.requests.at(-1)?.finish();
	const waited = await waiting;
	assert.deepEqual(waited.details, { action: "wait", waiting: [] });
	assert.deepEqual(updates, [{ action: "wait", waiting: ["scout"] }]);

	const stopped = await run({ action: "stop", name: "scout" });
	assert.equal(stopped.text, "Stopped and removed scout.");
	assert.deepEqual(stopped.details, { action: "stop", name: "scout" });
});

test("manage_subagents renderCall handles streaming partial args and renderResult collapses inspect output", async (t) => {
	const { manageTool, inspect, finish } = await setup(t);
	const theme = { fg: (_color: unknown, text: string) => text, bold: (text: string) => text } as Theme;
	const renderCall = manageTool.renderCall;
	const renderResult = manageTool.renderResult;
	assert.ok(renderCall);
	assert.ok(renderResult);

	for (const partial of [{}, { request: {} }, { request: { action: "insp" } }]) {
		const component: Component = renderCall(partial as never, theme, {} as never);
		assert.equal(component.render(80).join("\n").trim(), "manage_subagents");
	}

	const partialInspect = renderCall({ request: { action: "inspect" } } as never, theme, {} as never);
	assert.doesNotMatch(partialInspect.render(80).join("\n"), /undefined/);

	await finish("Result text");
	const inspected = await inspect();
	const toolResult = { content: [{ type: "text" as const, text: inspected.text }], details: inspected.details };
	const collapsed = renderResult(toolResult as never, { expanded: false, isPartial: false }, theme, {
		isError: false,
	} as never)
		.render(120)
		.join("\n");
	const expanded = renderResult(toolResult as never, { expanded: true, isPartial: false }, theme, {
		isError: false,
	} as never)
		.render(120)
		.join("\n");
	assert.match(collapsed, /more lines/);
	assert.doesNotMatch(expanded, /more lines/);
	assert.match(expanded, /Session file:/);
});
