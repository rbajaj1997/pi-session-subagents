import { realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	type AgentSession,
	createAgentSessionFromServices,
	createAgentSessionServices,
	createCodemodeExtension,
	createMcpExtension,
	createToolSearchExtension,
	type ExtensionContext,
	getAgentDir,
	hasTrustRequiringProjectResources,
	type LoadExtensionsResult,
	ProjectTrustStore,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { isSubagentTool } from "./tools";

export type WorkerModel = NonNullable<ExtensionContext["model"]>;

export interface WorkerSessionOptions {
	cwd: string;
	model: string | undefined;
	thinking: ThinkingLevel;
	tools: string[];
	onExtensionError: (message: string) => void;
}

export interface WorkerSession {
	session: AgentSession;
	modelLabel: string;
	warnings: string[];
}

const SYSTEM_PROMPT = `You are a session-scoped worker subagent created by a parent pi session.

Important rules:
- You have your own isolated context window and conversation history.
- Do not assume access to the parent agent's hidden reasoning or other subagents' context.
- Focus only on the current delegated task.
- If you receive a later instruction, treat it as a continuation or steering update from the parent.
- When you finish, end with a concise final answer describing the result.`;

export function resolveCwd(parentCwd: string, cwd: string | undefined): string {
	const resolved = realpathSync(resolve(parentCwd, cwd || "."));
	if (!statSync(resolved).isDirectory()) throw new Error(`Not a directory: ${resolved}`);
	return resolved;
}

export async function createWorkerSession(
	ctx: ExtensionContext,
	options: WorkerSessionOptions,
): Promise<WorkerSession> {
	const { cwd, tools } = options;
	const agentDir = getAgentDir();
	const trusted =
		cwd === realpathSync(ctx.cwd) ? ctx.isProjectTrusted() : new ProjectTrustStore(agentDir).get(cwd) === true;
	const services = await createAgentSessionServices({
		cwd,
		agentDir,
		settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: trusted }),
		resourceLoaderOptions: {
			noPromptTemplates: true,
			noThemes: true,
			extensionFactories: builtinExtensionsFor(tools),
			extensionsOverride: withoutSubagentExtensions,
			appendSystemPrompt: [SYSTEM_PROMPT],
		},
	});
	const runtime = services.modelRuntime;

	let created: Awaited<ReturnType<typeof createAgentSessionFromServices>>;
	let model: WorkerModel;
	try {
		const parent = ctx.model && runtime.getModel(ctx.model.provider, ctx.model.id);
		if (!options.model?.trim() && ctx.model && !parent)
			throw new Error(
				`Model ${ctx.model.provider}/${ctx.model.id} is not registered in the worker's independent runtime. Parent-only provider/model overrides are not inherited.`,
			);
		model = resolveModel(options.model, await runtime.getAvailable(), parent);
		created = await createAgentSessionFromServices({
			services,
			sessionManager: SessionManager.create(cwd, join(agentDir, "subagent-sessions"), {
				parentSession: ctx.sessionManager.getSessionFile(),
			}),
			model,
			thinkingLevel: options.thinking,
			tools,
		});
	} catch (error) {
		await runtime.settleCredentialWrites();
		throw error;
	}

	const { session, extensionsResult } = created;
	const warnings = [
		...(!trusted && hasTrustRequiringProjectResources(cwd)
			? [`Project resources in ${cwd} were not loaded because the folder is not trusted.`]
			: []),
		...services.diagnostics.map((diagnostic) => diagnostic.message),
		...extensionsResult.errors.map((error) => `Extension ${error.path}: ${error.error}`),
		...(extensionsResult.warnings ?? []).map((warning) => `Extension ${warning.path}: ${warning.warning}`),
	];
	try {
		await session.bindExtensions({
			onError: (error) => {
				const warning = `Extension ${error.extensionPath} (${error.event}): ${error.error}`;
				warnings.push(warning);
				options.onExtensionError(warning);
			},
		});
		session.setActiveToolsByName(tools);
		return { session, modelLabel: `${model.provider}/${model.id}`, warnings };
	} catch (error) {
		await closeWorkerSession(session);
		throw error;
	}
}

export async function closeWorkerSession(session: AgentSession): Promise<void> {
	try {
		await session.abort();
		// dispose() does not emit session_shutdown, which worker extensions such as MCP need to clean up.
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	} finally {
		session.dispose();
		await session.modelRuntime.settleCredentialWrites();
	}
}

const normalize = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** Every query word must appear in `provider/id name`. An exact id wins, then the shortest id. */
export function resolveModel(
	query: string | undefined,
	available: readonly WorkerModel[],
	fallback: WorkerModel | undefined,
): WorkerModel {
	const words = (query ?? "").split(/\s+/).map(normalize).filter(Boolean);
	if (words.length === 0) {
		if (query?.trim()) throw new Error(`No available model matches "${query}".`);
		const model = fallback ?? available[0];
		if (!model) throw new Error("No model available for subagent.");
		return model;
	}
	const exact = words.join("");
	const rank = (model: WorkerModel): number =>
		normalize(model.id) === exact || normalize(`${model.provider}/${model.id}`) === exact ? -1 : model.id.length;
	const [best] = available
		.filter((model) => words.every((word) => normalize(`${model.provider}/${model.id} ${model.name}`).includes(word)))
		.sort((a, b) => rank(a) - rank(b));
	if (!best) throw new Error(`No available model matches "${query}".`);
	return best;
}

function builtinExtensionsFor(tools: string[]) {
	const codemode = tools.includes("codemode");
	const toolSearch = tools.includes("tool_search");
	return [
		...(codemode ? [createCodemodeExtension()] : []),
		...(toolSearch ? [createToolSearchExtension()] : []),
		...(codemode || toolSearch || tools.some((name) => name.startsWith("mcp__")) ? [createMcpExtension()] : []),
	];
}

export function withoutSubagentExtensions(base: LoadExtensionsResult): LoadExtensionsResult {
	return {
		...base,
		extensions: base.extensions.filter((extension) => ![...extension.tools.keys()].some(isSubagentTool)),
	};
}
