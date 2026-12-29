import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { fauxAssistantMessage, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import {
	type ExtensionFactory,
	type ExtensionUIContext,
	initTheme,
	type KeybindingsManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type OverlayHandle,
	type Terminal,
	type TUI,
	TuiAltScreen,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import { finish, heldResponse, setup, text } from "./helpers/pi";

interface Overlay {
	handle: OverlayHandle;
	component: Component;
	close(): void;
	closed(): boolean;
}

function screen(t: TestContext, regular: boolean, hasRouting: boolean) {
	let input = (_data: string) => {};
	let backgroundClicks = 0;
	const noop = () => {};
	const terminal: Terminal & { rows: number; columns: number } = {
		rows: 24,
		columns: 100,
		kittyProtocolActive: false,
		start: (read) => {
			input = read;
		},
		stop: noop,
		drainInput: async () => {},
		write: noop,
		moveBy: noop,
		hideCursor: noop,
		showCursor: noop,
		clearLine: noop,
		clearFromCursor: noop,
		clearScreen: noop,
		setTitle: noop,
		setProgress: noop,
		setProgramStatus: noop,
	};
	const tui = regular ? new TuiMainScreen(terminal, false) : new TuiAltScreen(terminal, false);
	const ref = new Proxy(tui, {
		get: (target, property) => {
			if (!hasRouting && property === "dispatchMouseToOverlay") return undefined;
			const value: unknown = Reflect.get(target, property, target);
			return typeof value === "function" ? (...args: unknown[]) => Reflect.apply(value, target, args) : value;
		},
	});
	const root: Component = {
		render: (width) => Array.from({ length: terminal.rows }, () => "background".padEnd(width)),
		invalidate: noop,
		handleMouse: (event) => {
			if (event.type === "click") backgroundClicks++;
			return { handled: true };
		},
	};
	if (tui instanceof TuiAltScreen) tui.setLayoutRoot(root);
	else tui.addChild(root);
	tui.start();
	t.after(() => tui.stop());
	const mouse = (button: number, col: number, row: number, release = false) =>
		input(`\x1b[<${button};${col + 1};${row + 1}${release ? "m" : "M"}`);
	return {
		tui,
		ref,
		terminal,
		input: (data: string) => input(data),
		mouse,
		click: (col: number, row: number, button = 0) => {
			mouse(button, col, row);
			mouse(button, col, row, true);
		},
		backgroundClicks: () => backgroundClicks,
	};
}

async function mount(
	t: TestContext,
	{
		regular = false,
		hasBounds = true,
		hasRouting = true,
		mode = "tui",
		workerTokensPerSecond,
		parentFactory,
	}: {
		regular?: boolean;
		hasBounds?: boolean;
		hasRouting?: boolean;
		mode?: "tui" | "rpc";
		workerTokensPerSecond?: number;
		parentFactory?: ExtensionFactory;
	} = {},
) {
	initTheme("dark", false);
	const view = screen(t, regular, hasRouting);
	let ready = Promise.withResolvers<Overlay>();
	let widget: Component | undefined;
	let selected: string | undefined;
	const opened = new Set<Overlay>();
	const notices: string[] = [];
	const ui: Partial<ExtensionUIContext> = {
		notify: (message) => {
			notices.push(message);
		},
		select: async (_title, options) => options.find((option) => option.startsWith(`${selected} [`)),
		setWidget: (_key: string, factory?: string[] | ((tui: TUI, theme: Theme) => Component)) => {
			widget =
				typeof factory === "function"
					? factory(view.ref, app.session.extensionRunner.getUIContext().theme)
					: undefined;
		},
		custom: async <T>(
			factory: Parameters<ExtensionUIContext["custom"]>[0],
			options?: Parameters<ExtensionUIContext["custom"]>[1],
		) => {
			const completion = Promise.withResolvers<T>();
			const theme = app.session.extensionRunner.getUIContext().theme;
			const keys = {
				matches: (data: string, name: string) => data === "x" && name === "app.thinking.toggle",
			} as KeybindingsManager;
			const component = await factory(view.ref, theme, keys, (result) => {
				completion.resolve(result as T);
				overlay.close();
			});
			const overlayOptions =
				typeof options?.overlayOptions === "function" ? options.overlayOptions() : options?.overlayOptions;
			const handle = view.tui.showOverlay(component, overlayOptions);
			const overlay: Overlay = {
				handle,
				component,
				close: () => {
					if (opened.delete(overlay)) {
						handle.hide();
						component.dispose?.();
						completion.resolve(undefined as T);
					}
				},
				closed: () => !opened.has(overlay),
			};
			opened.add(overlay);
			options?.onHandle?.(hasBounds ? handle : { ...handle, getBounds: () => undefined });
			view.tui.renderNow();
			ready.resolve(overlay);
			return completion.promise;
		},
	};
	const app = await setup(t, { mode, ui, workerTokensPerSecond, parentFactory });
	t.after(() => {
		for (const overlay of opened) overlay.close();
	});
	return {
		...view,
		...app,
		notices,
		currentWidget: () => widget,
		open: async (name: string, choose?: string) => {
			selected = choose;
			ready = Promise.withResolvers<Overlay>();
			const command = app.session.prompt(`/subagents:inspect ${name}`);
			const overlay = await Promise.race([ready.promise, command.then(() => undefined)]);
			assert.ok(overlay, `No overlay: ${notices.join(", ")} ${app.errors.join(", ")}`);
			return overlay;
		},
		waitForOverlay: () => ready.promise,
	};
}

const rendered = (component: Component) => stripVTControlCharacters(component.render(80).join("\n"));

test("the widget selects worker rows but not its header or overflow, and disappears when empty", async (t) => {
	const app = await mount(t);
	for (let n = 0; n < 12; n++) assert.equal((await app.spawn({ name: `scout-${n}` })).isError, false);
	const widget = app.currentWidget();
	assert.ok(widget);
	assert.match(rendered(widget), /click to inspect/);
	assert.match(rendered(widget), /\+2 more/);
	const click = (y: number, type: "press" | "click" = "click") =>
		widget.handleMouse?.({
			type,
			x: 0,
			y,
			screenX: 0,
			screenY: y,
			width: 80,
			height: 12,
			button: "left",
			shift: false,
			alt: false,
			ctrl: false,
		});
	assert.equal(click(0), undefined);
	assert.equal(click(11), undefined);
	assert.deepEqual(click(2, "press"), { handled: true });
	assert.deepEqual(click(2), { handled: true });
	const inspector = await app.waitForOverlay();
	assert.match(rendered(inspector.component), /scout-1 ·/);
	app.input("q");
	await app.session.prompt("/subagents off");
	assert.equal(app.currentWidget(), undefined);
});

test("the inspector picks a worker by name or menu and explains when it cannot open", async (t) => {
	const app = await mount(t, { regular: true });
	await app.session.prompt("/subagents:inspect");
	assert.match(app.notices.at(-1) ?? "", /No subagents/);
	assert.equal((await app.spawn({ name: "scout" })).isError, false);
	const widget = app.currentWidget();
	assert.ok(widget);
	assert.doesNotMatch(rendered(widget), /click to inspect/);
	await app.session.prompt("/subagents:inspect missing");
	assert.match(app.notices.at(-1) ?? "", /Unknown subagent: missing/);
	await app.session.prompt("/subagents:inspect");
	const overlay = await app.open("", "scout");
	assert.match(rendered(overlay.component), /^╭─+╮\n.*scout/);
	app.input("q");
	assert.equal(overlay.closed(), true);
});

test("outside left clicks dismiss without activating the main view, while other gestures stay in the inspector", async (t) => {
	const app = await mount(t);
	const work = heldResponse("Done.");
	app.worker.setResponses([work.respond]);
	assert.equal((await app.spawn({ name: "scout", task: "Work." })).isError, false);
	await work.entered;
	const overlay = await app.open("scout");
	const bounds = overlay.handle.getBounds();
	assert.ok(bounds);
	app.click(bounds.col, bounds.row);
	app.click(bounds.col + bounds.width - 1, bounds.row + bounds.height - 1);
	app.mouse(65, 0, 10);
	app.click(0, 10, 1);
	app.click(0, 10, 2);
	const baseline = app.backgroundClicks();
	for (const col of [0, bounds.col + 2]) {
		app.mouse(0, col, 10);
		app.mouse(32, 1, 10);
		app.mouse(32, col, 10);
		app.mouse(0, col, 10, true);
	}
	assert.equal(overlay.closed(), false);
	assert.equal(app.backgroundClicks(), baseline);
	app.mouse(4, 0, 10);
	assert.equal(overlay.closed(), false);
	app.mouse(4, 0, 10, true);
	assert.equal(overlay.closed(), true);
	assert.equal(app.backgroundClicks(), baseline);
	app.tui.renderNow();
	app.click(0, 10);
	assert.equal(app.backgroundClicks(), baseline + 1);
	assert.match(text(await app.manage("list")), /scout \[running/);
});

test("outside-click routing tracks resize and overlay focus, and restores background clicks after reopening", async (t) => {
	const app = await mount(t);
	assert.equal((await app.spawn({ name: "scout" })).isError, false);
	const first = await app.open("scout");
	app.click(6, 10);
	assert.equal(first.closed(), false);
	app.terminal.columns = 200;
	app.tui.renderNow();
	app.click(6, 10);
	assert.equal(first.closed(), true);
	const second = await app.open("scout");
	let clicks = 0;
	const other: Component = {
		render: () => ["Other"],
		invalidate: () => {},
		handleMouse: (event) => {
			if (event.type === "click") clicks++;
			return { handled: true };
		},
	};
	const focused = app.tui.showOverlay(other, { row: 0, col: 0, width: 20 });
	app.tui.renderNow();
	app.click(0, 0);
	assert.equal(clicks, 1);
	assert.equal(second.closed(), false);
	focused.hide();
	const passive = app.tui.showOverlay(other, { row: 0, col: 0, width: 20, nonCapturing: true });
	app.tui.renderNow();
	app.click(0, 0);
	assert.equal(clicks, 1);
	assert.equal(second.closed(), true);
	passive.hide();
	const third = await app.open("scout");
	app.input("q");
	assert.equal(third.closed(), true);
	app.tui.renderNow();
	app.click(0, 10);
	assert.equal(app.backgroundClicks(), 1);
});

for (const missing of ["bounds", "routing"] as const) {
	test(`without fullscreen overlay ${missing}, mouse bypasses dismissal and the keyboard still closes it`, async (t) => {
		const app = await mount(t, { hasBounds: missing !== "bounds", hasRouting: missing !== "routing" });
		assert.equal((await app.spawn({ name: "scout" })).isError, false);
		const overlay = await app.open("scout");
		app.click(0, 10);
		assert.equal(overlay.closed(), false);
		assert.equal(app.backgroundClicks(), 1);
		app.input("q");
		assert.equal(overlay.closed(), true);
	});
}

test("the live inspector follows the transcript and End resumes following after scrolling up", async (t) => {
	const app = await mount(t);
	const task = Array.from({ length: 30 }, (_, i) => `Task line ${i}`).join("\n");
	const work = heldResponse("Last line of the answer.");
	app.worker.setResponses([work.respond]);
	assert.equal((await app.spawn({ name: "scout", task })).isError, false);
	await work.entered;
	const overlay = await app.open("scout");
	assert.match(rendered(overlay.component), /<1m · ~\$0\.000 total/);
	assert.match(rendered(overlay.component), /Task line 29/);
	overlay.component.handleInput?.("\x1b[H");
	assert.doesNotMatch(rendered(overlay.component), /Task line 29/);
	assert.match(rendered(overlay.component), /End follows/);
	await finish(app.session, app.parent, work.release);
	assert.doesNotMatch(rendered(overlay.component), /Last line of the answer/);
	overlay.component.handleInput?.("\x1b[F");
	assert.match(rendered(overlay.component), /Last line of the answer/);
	overlay.component.handleInput?.("\x1b");
	assert.equal(overlay.closed(), true);
});

test("streaming inspector content does not accumulate across frames with unchanged history", async (t) => {
	const app = await mount(t, { workerTokensPerSecond: 20 });
	const work = heldResponse(`STREAM_MARKER ${"steady output ".repeat(12)}`);
	app.worker.setResponses([work.respond]);
	assert.equal((await app.spawn({ name: "scout", task: "Stream a response." })).isError, false);
	await work.entered;
	const overlay = await app.open("scout");
	work.release();
	const frames: string[] = [];
	const deadline = Date.now() + 3_000;
	while (Date.now() < deadline) {
		const frame = rendered(overlay.component);
		if (frame.includes("STREAM_MARKER")) {
			frames.push(frame);
			if (frames.length === 2) break;
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	assert.equal(frames.length, 2, "expected to render multiple frames during streaming");
	for (const frame of frames) assert.equal(frame.match(/STREAM_MARKER/g)?.length, 1, frame);
});

test("RPC never shows the widget and points users to tool inspection", async (t) => {
	const app = await mount(t, { mode: "rpc" });
	assert.equal((await app.spawn()).isError, false);
	assert.equal(app.currentWidget(), undefined);
	await app.session.prompt("/subagents:inspect worker");
	assert.match(app.notices.at(-1) ?? "", /Use manage_subagents/);
});

test("dismissing a lower inspector out of order does not consume clicks after the focused one closes", async (t) => {
	const app = await mount(t);
	assert.equal((await app.spawn({ name: "scout" })).isError, false);
	const lower = await app.open("scout");
	const upper = await app.open("scout");
	lower.close();
	app.tui.renderNow();
	app.click(0, 10);
	assert.equal(upper.closed(), true);
	assert.equal(app.backgroundClicks(), 0);
	app.tui.renderNow();
	app.click(0, 10);
	assert.equal(app.backgroundClicks(), 1);
});

test("the inspector keeps total cost across runs and measures elapsed whole minutes for the current run", async (t) => {
	const app = await mount(t);
	// Faux provides counts but always zero cost. Add a fixed recorded charge for each reply.
	app.install((pi) => {
		pi.on("message_end", ({ message }) => {
			if (message.role !== "assistant") return;
			return {
				message: {
					...message,
					usage: {
						...message.usage,
						cost: { input: 0, output: 0.123, cacheRead: 0, cacheWrite: 0, total: 0.123 },
					},
				},
			};
		});
	});
	t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
	const work = heldResponse("First paid response.");
	app.worker.setResponses([work.respond]);
	assert.equal((await app.spawn({ name: "scout", task: "Work." })).isError, false);
	await work.entered;
	const overlay = await app.open("scout");
	const cost = () => Number(rendered(overlay.component).match(/~\$([0-9.]+) total/)?.[1]);
	t.mock.timers.tick(59_999);
	assert.match(rendered(overlay.component), /<1m/);
	t.mock.timers.tick(1);
	assert.match(rendered(overlay.component), / · 1m ·/);
	await finish(app.session, app.parent, work.release);
	const first = cost();
	assert.equal(first, 0.123);
	t.mock.timers.tick(60_000);
	assert.match(rendered(overlay.component), / · 1m ·/);
	const next = heldResponse("Second paid response.");
	app.worker.setResponses([next.respond]);
	assert.equal((await app.manage("message", { name: "scout", message: "More work." })).isError, false);
	await next.entered;
	assert.match(rendered(overlay.component), /<1m/);
	assert.equal(cost(), first);
	await finish(app.session, app.parent, next.release);
	assert.equal(cost(), 0.246);
});

test("the inspector can hide thinking without changing the parent and uses native tool cards", async (t) => {
	const app = await mount(t);
	const work = heldResponse("Finished.");
	app.worker.setResponses([
		fauxAssistantMessage([fauxThinking("A private thought."), fauxToolCall("read", { path: "missing-note" })]),
		work.respond,
	]);
	assert.equal((await app.spawn({ name: "scout", task: "Read a note." })).isError, false);
	await work.entered;
	const overlay = await app.open("scout");
	const content = rendered(overlay.component);
	assert.match(content, /A private thought/);
	assert.match(content, /missing-note/);
	const previous = app.session.settingsManager.getHideThinkingBlock();
	overlay.component.handleInput?.("x");
	assert.doesNotMatch(rendered(overlay.component), /A private thought/);
	assert.equal(app.session.settingsManager.getHideThinkingBlock(), previous);
	await finish(app.session, app.parent, work.release);
});

test("hidden thinking uses the label another extension announces, and a blank label hides it completely", async (t) => {
	let announce = (_label: string | undefined) => {};
	const app = await mount(t, {
		parentFactory: (pi) => {
			announce = (label) => pi.events.emit("ui:hidden-thinking-label", label);
		},
	});
	const work = heldResponse("Finished.");
	app.worker.setResponses([
		fauxAssistantMessage([fauxThinking("A private thought."), fauxToolCall("read", { path: "missing-note" })]),
		work.respond,
	]);
	assert.equal((await app.spawn({ name: "scout", task: "Read a note." })).isError, false);
	await work.entered;
	const hiddenView = async () => {
		const overlay = await app.open("scout");
		overlay.component.handleInput?.("x");
		const content = rendered(overlay.component);
		overlay.close();
		return content;
	};

	assert.match(await hiddenView(), /Thinking\.\.\./);
	announce("Reasoning");
	assert.match(await hiddenView(), /Reasoning/);
	announce("");
	const blank = await app.open("scout");
	blank.component.handleInput?.("x");
	assert.doesNotMatch(rendered(blank.component), /Thinking\.\.\.|Reasoning|A private thought/);
	blank.component.handleInput?.("x");
	assert.match(rendered(blank.component), /A private thought/);
	blank.close();
	announce(undefined);
	assert.match(await hiddenView(), /Thinking\.\.\./);
	await finish(app.session, app.parent, work.release);
});

test("a partially streamed inspect call renders safely and its completed result expands to show the session", async (t) => {
	const app = await mount(t);
	assert.equal((await app.spawn()).isError, false);
	const result = await app.manage("inspect", { name: "worker" });
	assert.equal(result.isError, false);
	const tool = app.session.getToolDefinition("manage_subagents");
	assert.ok(tool?.renderCall && tool.renderResult);
	const theme = app.session.extensionRunner.getUIContext().theme;
	const renderContext = {
		args: {},
		toolCallId: result.toolCallId,
		invalidate: () => {},
		lastComponent: undefined,
		state: {},
		cwd: app.cwd,
		executionStarted: true,
		argsComplete: false,
		isPartial: false,
		expanded: false,
		showImages: false,
		isError: false,
		durationMs: undefined,
		outputPad: 0,
		keyText: () => "",
		keyHint: () => "",
	};
	for (const partial of [{}, { request: {} }, { request: { action: "inspect" } }]) {
		const call = tool.renderCall(partial, theme, renderContext);
		assert.match(rendered(call), /manage_subagents/);
		assert.doesNotMatch(rendered(call), /undefined/);
	}
	const brief = tool.renderResult(
		{ ...result, details: result.details },
		{ expanded: false, isPartial: false },
		theme,
		renderContext,
	);
	const full = tool.renderResult({ ...result, details: result.details }, { expanded: true, isPartial: false }, theme, {
		...renderContext,
		expanded: true,
	});
	assert.match(rendered(brief), /more lines/);
	assert.doesNotMatch(rendered(brief), /Session file:/);
	assert.match(rendered(full), /Session file:/);
});
