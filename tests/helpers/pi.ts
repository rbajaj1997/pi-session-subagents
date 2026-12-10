import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	type AgentSessionEvent,
	createAgentSessionFromServices,
	createAgentSessionServices,
	type ExtensionFactory,
	type ExtensionUIContext,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import extension from "../../src/index";

function sandbox(t: TestContext, extraEnv: Record<string, string> | undefined) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-subagent-test-")));
	const cwd = join(root, "work");
	const agentDir = join(root, "agent");
	const home = join(root, "home");
	mkdirSync(cwd);
	mkdirSync(home);
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	const env = { ...process.env };
	for (const key of Object.keys(process.env)) delete process.env[key];
	Object.assign(process.env, {
		PATH: env.PATH ?? "",
		HOME: home,
		USERPROFILE: home,
		PI_CODING_AGENT_DIR: agentDir,
		PI_TELEMETRY: "0",
		...extraEnv,
	});
	// Fail on any attempted fetch, even when Pi handles the error.
	const fetch = t.mock.method(globalThis, "fetch", async () => {
		throw new Error("Unexpected network request");
	});
	const connect = t.mock.method(Socket.prototype, "connect", () => {
		throw new Error("Unexpected socket connection");
	});
	return {
		cwd,
		agentDir,
		assertOffline: () => {
			assert.equal(fetch.mock.callCount(), 0);
			assert.equal(connect.mock.callCount(), 0);
		},
		cleanup: () => {
			for (const key of Object.keys(process.env)) delete process.env[key];
			Object.assign(process.env, env);
			rmSync(root, { force: true, recursive: true });
		},
	};
}

export async function setup(
	t: TestContext,
	options: Parameters<AgentSession["bindExtensions"]>[0] & {
		ui?: Partial<ExtensionUIContext>;
		env?: Record<string, string>;
		tools?: string[] | null;
		parentFactory?: ExtensionFactory;
		workerTokensPerSecond?: number;
	} = {},
) {
	const {
		ui,
		env: extraEnv,
		tools = ["read", "spawn_subagent", "manage_subagents"],
		parentFactory,
		workerTokensPerSecond,
		...bindings
	} = options;
	const { cwd, agentDir, cleanup, assertOffline } = sandbox(t, extraEnv);
	const providerKey = "pi-session-subagents.test.providers";
	const providers: Record<symbol, unknown> = globalThis as typeof globalThis & Record<symbol, unknown>;
	const parent = fauxProvider({
		provider: "scripted-parent",
		models: [
			{ id: "host", reasoning: true },
			{ id: "small", name: "Host Small" },
		],
	});
	const worker = fauxProvider({
		provider: "scripted-worker",
		...(workerTokensPerSecond === undefined ? {} : { tokensPerSecond: workerTokensPerSecond }),
		models: [
			{ id: "small-extended", name: "Compact Scout Extended", reasoning: true },
			{ id: "small", name: "Compact Scout", reasoning: true },
			{ id: "scout", name: "Deep Scout", reasoning: true },
		],
	});
	providers[Symbol.for(providerKey)] = [parent.provider, worker.provider];
	let close: (() => Promise<void>) | undefined;
	t.after(async () => {
		try {
			await close?.();
			assertOffline();
		} finally {
			delete providers[Symbol.for(providerKey)];
			cleanup();
		}
	});
	writeFileSync(
		join(agentDir, "extensions", "scripted.js"),
		`export default pi => {
		for (const provider of globalThis[Symbol.for(${JSON.stringify(providerKey)})]) pi.registerProvider(provider);
	};`,
	);
	const services = await createAgentSessionServices({
		cwd,
		agentDir,
		resourceLoaderOptions: { extensionFactories: parentFactory ? [extension, parentFactory] : [extension] },
	});
	assert.deepEqual(services.diagnostics, []);
	const { session } = await createAgentSessionFromServices({
		services,
		model: parent.getModel(),
		sessionManager: SessionManager.create(cwd, join(agentDir, "sessions")),
		tools: tools ?? undefined,
	});
	let closed = false;
	close = async () => {
		if (closed) return;
		closed = true;
		try {
			await session.abort();
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		} finally {
			session.dispose();
			await session.modelRuntime.settleCredentialWrites();
		}
	};
	const errors: string[] = [];
	await session.bindExtensions({
		...bindings,
		...(ui ? { uiContext: { ...session.extensionRunner.getUIContext(), ...ui } } : {}),
		onError: ({ error }) => errors.push(error),
	});
	function install(factory: ExtensionFactory) {
		const symbol = `${providerKey}.fixture`;
		providers[Symbol.for(symbol)] = factory;
		t.after(() => {
			delete providers[Symbol.for(symbol)];
		});
		writeFileSync(
			join(agentDir, "extensions", "fixture.js"),
			`export default globalThis[Symbol.for(${JSON.stringify(symbol)})];`,
		);
	}
	return {
		session,
		cwd,
		agentDir,
		parent,
		worker,
		errors,
		close,
		install,
		spawn: (args: Parameters<typeof fauxToolCall>[1] = {}) =>
			callTool(session, parent, "spawn_subagent", { model: "scripted-worker/small", ...args }),
		manage: (action: string, args: Parameters<typeof fauxToolCall>[1] = {}) =>
			callTool(session, parent, "manage_subagents", { request: { action, ...args } }),
	};
}

async function callTool(
	session: AgentSession,
	parent: ReturnType<typeof fauxProvider>,
	name: string,
	args: Parameters<typeof fauxToolCall>[1],
) {
	const call = fauxToolCall(name, args);
	parent.appendResponses([fauxAssistantMessage([call]), fauxAssistantMessage("Tool answered.")]);
	await session.prompt(`Run ${name}`);
	const output = session.messages.find((message) => message.role === "toolResult" && message.toolCallId === call.id);
	assert.ok(output?.role === "toolResult", `No result for ${name}`);
	return output;
}

export function text(result: { content: { type: string; text?: string }[] }) {
	return result.content.map((part) => part.text ?? "").join("\n");
}

export function heldResponse(answer: string) {
	const entered = Promise.withResolvers<TranscriptContext>();
	const finished = Promise.withResolvers<void>();
	return {
		entered: entered.promise,
		release: () => finished.resolve(),
		respond: async (context: TranscriptContext, options: { signal?: AbortSignal } | undefined) => {
			entered.resolve(context);
			const signal = options?.signal;
			const abort = () => finished.resolve();
			signal?.addEventListener("abort", abort, { once: true });
			if (signal?.aborted) abort();
			try {
				await finished.promise;
				return fauxAssistantMessage(answer);
			} finally {
				signal?.removeEventListener("abort", abort);
			}
		},
	};
}

export function nextEvent<E extends AgentSessionEvent["type"]>(
	session: AgentSession,
	type: E,
	matches: (event: Extract<AgentSessionEvent, { type: E }>) => boolean = () => true,
) {
	return new Promise<Extract<AgentSessionEvent, { type: E }>>((resolve) => {
		const unsubscribe = session.subscribe((event) => {
			if (event.type !== type) return;
			const entry = event as Extract<AgentSessionEvent, { type: E }>;
			if (!matches(entry)) return;
			unsubscribe();
			resolve(entry);
		});
	});
}

export function reports(session: AgentSession) {
	return session.messages.flatMap((message) =>
		message.role === "custom" && message.customType === "subagent-report" && typeof message.content === "string"
			? [
					{
						...message,
						content: message.content,
						payload: JSON.parse(message.content) as {
							agent: string;
							runId: number;
							status: string;
							error?: string;
							result: string;
							nextResultOffset?: number;
							sessionPath: string;
						},
					},
				]
			: [],
	);
}

export async function finish(session: AgentSession, parent: ReturnType<typeof fauxProvider>, release: () => void) {
	const settled = nextEvent(session, "agent_settled");
	parent.appendResponses([fauxAssistantMessage("Report read.")]);
	release();
	await settled;
	const last = reports(session).at(-1);
	assert.ok(last, "No worker report reached the parent");
	return last;
}
