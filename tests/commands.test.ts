import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	loadSkillsFromDir,
	type RegisteredCommand,
} from "@earendil-works/pi-coding-agent";
import register from "../src/index";
import { TestEvents } from "./helpers/events";

function setup() {
	const commands = new Map<string, Pick<RegisteredCommand, "handler">>();
	const registeredTools: { name: string; defaultActive?: boolean; promptSnippet?: string }[] = [];
	const events = new TestEvents();
	const requests: string[] = [];
	const notifications: { text: string; level?: string }[] = [];
	let activeTools = ["read", "bash", "spawn_subagent", "manage_subagents"];
	const pi = {
		getActiveTools: () => activeTools,
		setActiveTools: (names) => {
			activeTools = names;
		},
		registerTool: (tool) => {
			registeredTools.push({
				name: tool.name,
				defaultActive: tool.defaultActive,
				promptSnippet: tool.promptSnippet,
			});
		},
		registerMessageRenderer: () => {},
		registerCommand: (name, command) => {
			commands.set(name, command);
		},
		on: events.on,
		sendUserMessage: (text) => {
			assert.ok(typeof text === "string");
			requests.push(text);
		},
	} satisfies Partial<ExtensionAPI>;
	register(pi as unknown as ExtensionAPI);
	const ctx = {
		hasUI: false,
		waitForIdle: async () => {},
		ui: {
			notify: (text: string, level?: string) => {
				notifications.push({ text, level });
			},
		},
	};
	return {
		events,
		ctx,
		requests,
		notifications,
		registeredTools,
		active: () => activeTools,
		setActive: (names: string[]) => {
			activeTools = names;
		},
		command: (args: string) => {
			const command = commands.get("subagents");
			assert.ok(command);
			return command.handler(args, ctx as ExtensionCommandContext);
		},
	};
}

test("registers spawn_subagent and manage_subagents active by default and exposes the bundled skill", async () => {
	const app = setup();
	assert.deepEqual(
		app.registeredTools.map((tool) => tool.name),
		["spawn_subagent", "manage_subagents"],
	);
	for (const tool of app.registeredTools) {
		assert.notEqual(tool.defaultActive, false);
		assert.equal(tool.promptSnippet, undefined);
	}
	const discovered = (await app.events.emit(
		{ type: "resources_discover", cwd: process.cwd(), reason: "startup" },
		app.ctx as ExtensionCommandContext,
	)) as { skillPaths?: string[] };
	assert.equal(discovered.skillPaths?.length, 1);
	const loaded = loadSkillsFromDir({ dir: discovered.skillPaths[0], source: "test" });
	assert.deepEqual(loaded.diagnostics, []);
	assert.equal(loaded.skills.length, 1);
	assert.equal(loaded.skills[0].name, "subagents");
	assert.ok(loaded.skills[0].description.length > 0);
});

test("session_start keeps subagent tools active", async () => {
	const app = setup();
	await app.events.emit({ type: "session_start", reason: "startup" }, app.ctx as ExtensionCommandContext);
	assert.deepEqual(app.active().toSorted(), ["read", "bash", "spawn_subagent", "manage_subagents"].toSorted());
});

test("turning subagents off preserves unrelated tools and waits for the parent to be idle", async () => {
	const app = setup();
	const idle = Promise.withResolvers<void>();
	const waiting = Promise.withResolvers<void>();
	app.ctx.waitForIdle = () => {
		waiting.resolve();
		return idle.promise;
	};
	const pending = app.command("OFF");
	await waiting.promise;
	assert.ok(app.active().includes("spawn_subagent"));
	idle.resolve();
	await pending;
	assert.deepEqual(app.active(), ["read", "bash"]);
	assert.deepEqual(app.requests, []);
});

test("turning subagents on re-enables both tools without sending a model request", async () => {
	const app = setup();
	await app.command("off");
	assert.deepEqual(app.active(), ["read", "bash"]);
	await app.command("on");
	assert.deepEqual(app.active().toSorted(), ["read", "bash", "spawn_subagent", "manage_subagents"].toSorted());
	assert.deepEqual(app.requests, []);
	await app.command("ON");
	assert.equal(app.active().length, 4);
});

test("turning subagents on restores missing tools when only one subagent tool is active", async () => {
	const app = setup();
	app.setActive(["read", "bash", "spawn_subagent"]);
	await app.command("on");
	assert.deepEqual(app.active().toSorted(), ["read", "bash", "spawn_subagent", "manage_subagents"].toSorted());
});

test("a request re-enables subagent tools and forwards the trimmed user instruction", async () => {
	const app = setup();
	await app.command("off");
	await app.command("  Create a scout using Haiku  ");
	assert.ok(app.active().includes("spawn_subagent"));
	assert.ok(app.active().includes("manage_subagents"));
	assert.deepEqual(app.requests, ["Create a scout using Haiku"]);
});

test("blank commands do not change active tools or send an empty model request", async () => {
	const app = setup();
	await app.command("off");
	app.ctx.hasUI = true;
	await app.command("   ");
	assert.deepEqual(app.active(), ["read", "bash"]);
	assert.deepEqual(app.requests, []);
	assert.equal(app.notifications.length, 1);
	assert.match(app.notifications[0].text, /Usage:/);
});

test("enabling waits for the parent's current turn before forwarding a new request", async () => {
	const app = setup();
	await app.command("off");
	const idle = Promise.withResolvers<void>();
	app.ctx.waitForIdle = () => idle.promise;
	const pending = app.command("Create a scout");
	assert.deepEqual(app.active(), ["read", "bash"]);
	assert.deepEqual(app.requests, []);
	idle.resolve();
	await pending;
	assert.ok(app.active().includes("spawn_subagent"));
	assert.deepEqual(app.requests, ["Create a scout"]);
});
