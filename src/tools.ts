import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	DEFAULT_MAX_BYTES,
	defineTool,
	type ExtensionContext,
	sessionEntryToContextMessages,
	type Theme,
	type ToolRenderResultOptions,
	truncateTail,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import type { MessageMode, Roster } from "./roster";
import { clip, formatDuration, oneLine, resultPage, shortModel, summarizeArgs, textOf } from "./text";
import type { Worker } from "./worker";

export const TOOL_NAMES = ["spawn_subagent", "manage_subagents"] as const;
export const isSubagentTool = (name: string): boolean => (TOOL_NAMES as readonly string[]).includes(name);

const THINKING_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

// Plain string enums, which every provider accepts without const rewriting.
const stringEnum = <T extends string>(values: T[], description?: string) =>
	Type.Unsafe<T>({ type: "string", enum: values, description });

const SpawnParams = Type.Object({
	name: Type.Optional(Type.String({ description: "Short worker name. Defaults to 'worker'." })),
	task: Type.Optional(Type.String({ description: "Initial task. Omit to create an idle worker." })),
	model: Type.Optional(Type.String({ description: "Fuzzy model query or provider/id." })),
	cwd: Type.Optional(Type.String({ description: "Working directory. Defaults to yours." })),
	tools: Type.Optional(
		Type.Array(Type.String(), { description: "Subset of your active tools. Defaults to all of them." }),
	),
	thinking: Type.Optional(stringEnum(THINKING_LEVELS, "Thinking level. Defaults to yours.")),
	timeoutMs: Type.Optional(Type.Integer({ minimum: 1, description: "Deadline in ms for the initial task." })),
});

const workerName = Type.String({ description: "Worker name" });
const ManageParams = Type.Object({
	request: Type.Union([
		Type.Object({ action: stringEnum(["list"]) }),
		Type.Object({
			action: stringEnum(["inspect"]),
			name: workerName,
			tailLines: Type.Optional(Type.Integer({ minimum: 1, description: "Recent transcript lines, up to 50KB" })),
			includeResult: Type.Optional(Type.Boolean({ description: "Include a page of the latest result" })),
			runId: Type.Optional(Type.Integer({ minimum: 1, description: "Expected run id from the report" })),
			resultOffset: Type.Optional(Type.Integer({ minimum: 0, description: "Character offset into the result" })),
		}),
		Type.Object({
			action: stringEnum(["message"]),
			name: workerName,
			message: Type.String({ description: "Instruction to send" }),
			timeoutMs: Type.Optional(Type.Integer({ minimum: 1, description: "Deadline in ms when starting a task" })),
		}),
		Type.Object({
			action: stringEnum(["wait"]),
			names: Type.Optional(Type.Array(Type.String(), { description: "Worker names; defaults to all running" })),
			timeoutMs: Type.Optional(Type.Integer({ minimum: 1, description: "Stop waiting after this many ms" })),
		}),
		Type.Object({ action: stringEnum(["stop"]), name: workerName }),
	]),
});
type InspectRequest = Extract<Static<typeof ManageParams>["request"], { action: "inspect" }>;

interface SpawnDetails {
	name: string;
	model: string;
	thinking: ThinkingLevel;
	started: boolean;
	missingTools: string[];
	warnings: string[];
}

type ManageDetails =
	| { action: "list" | "inspect" }
	| { action: "message"; name: string; mode: MessageMode }
	| { action: "wait"; waiting: string[] }
	| { action: "stop"; name: string };

const result = <D>(text: string, details: D): AgentToolResult<D> => ({ content: [{ type: "text", text }], details });
const listOrNone = (items: readonly string[]): string => items.join(", ") || "(none)";

export const subagentTools = (roster: Roster) => [spawnTool(roster), manageTool(roster)];

function spawnTool(roster: Roster) {
	return defineTool<typeof SpawnParams, SpawnDetails>({
		name: "spawn_subagent",
		label: "Spawn Subagent",
		description:
			"Create a session-scoped worker with its own context. Pass task to start it immediately, or omit task to leave it idle.",
		promptGuidelines: ["Only call spawn_subagent when the user asks to delegate work or create workers."],
		parameters: SpawnParams,
		async execute(_id, params, signal, _onUpdate, ctx: ExtensionContext) {
			const worker = await roster.spawn(params, ctx, signal);
			const details: SpawnDetails = {
				name: worker.name,
				model: worker.info.modelLabel,
				thinking: worker.session.thinkingLevel,
				started: worker.status === "running",
				missingTools: worker.missingTools(),
				warnings: worker.info.warnings,
			};
			const head = `Spawned ${details.name} (${details.model}, thinking ${details.thinking})`;
			return result(
				[
					details.started ? `${head} and started: ${worker.task}` : `${head}, idle and ready. No model call made.`,
					"Model/auth runtime: independent. Parent-only runtime overrides are not inherited.",
					`Enabled tools: ${listOrNone(worker.session.getActiveToolNames())}`,
					...(details.missingTools.length > 0
						? [`Missing requested tools: ${details.missingTools.join(", ")}`]
						: []),
					...details.warnings.map((warning) => `Warning: ${warning}`),
				].join("\n"),
				details,
			);
		},
		renderCall: (args, theme) =>
			callLine(theme, "spawn_subagent", args.name || args.model || "worker", args.task?.trim() || "(idle)"),
		renderResult: (output, options, theme, context) =>
			resultLine(output, options, theme, context, () => {
				const { name, model, thinking, started, missingTools, warnings } = output.details;
				return [
					theme.fg("success", "✓ ") +
						theme.bold(name) +
						theme.fg("muted", ` · ${shortModel(model)} · ${thinking} · ${started ? "started" : "idle"}`),
					...(missingTools.length > 0 ? [theme.fg("warning", `Missing tools: ${missingTools.join(", ")}`)] : []),
					...warnings.map((warning) => theme.fg("warning", warning)),
				].join("\n");
			}),
	});
}

function manageTool(roster: Roster) {
	return defineTool<typeof ManageParams, ManageDetails>({
		name: "manage_subagents",
		label: "Manage Subagents",
		description: "Manage existing session subagents: list, inspect, message, wait, or stop.",
		promptGuidelines: [
			"Worker completion reports arrive automatically; only use manage_subagents with action wait when you need results now or the user asks you to wait.",
		],
		parameters: ManageParams,
		async execute(_id, { request }, signal, onUpdate) {
			switch (request.action) {
				case "list": {
					const lines = roster
						.list()
						.map(
							(worker) =>
								`${worker.name} [${worker.status} · ${shortModel(worker.info.modelLabel)}] — ${clip(worker.task || "(idle)", 90)}`,
						);
					return result(lines.join("\n") || "No subagents.", { action: "list" });
				}
				case "inspect":
					return result(inspectText(roster.find(request.name), request), { action: "inspect" });
				case "message": {
					const { worker, mode } = await roster.message(request.name, request.message, request.timeoutMs);
					const verb = {
						steer: "Steered",
						start: "Started",
						handled: "An input handler in the worker consumed the message for",
					}[mode];
					return result(`${verb} ${worker.name}: ${request.message}`, {
						action: "message",
						name: worker.name,
						mode,
					});
				}
				case "wait": {
					const waiting = await roster.waitFor(request.names, request.timeoutMs, signal, (names) =>
						onUpdate?.(
							result(`Waiting on ${names.length} subagent(s): ${names.join(", ")}`, {
								action: "wait",
								waiting: names,
							}),
						),
					);
					const text =
						waiting.length > 0
							? `Stopped waiting after ${formatDuration(request.timeoutMs ?? 0)}. Still running: ${waiting.join(", ")}.`
							: "All awaited subagents have finished.";
					return result(text, { action: "wait", waiting });
				}
				case "stop": {
					const worker = await roster.stop(request.name);
					return result(`Stopped and removed ${worker.name}.`, { action: "stop", name: worker.name });
				}
			}
		},
		renderCall: renderManageCall,
		renderResult: (output, options, theme, context) =>
			resultLine(output, options, theme, context, (text) => {
				const details = output.details;
				switch (details.action) {
					case "message": {
						const icon = { steer: "↪ steered ", start: "▶ started ", handled: "✓ handled by " }[details.mode];
						return theme.fg("success", icon) + theme.bold(details.name);
					}
					case "wait":
						return details.waiting.length > 0
							? theme.fg("warning", `… still running: ${details.waiting.join(", ")}`)
							: theme.fg("success", "✓ all finished");
					case "stop":
						return theme.fg("muted", "■ removed ") + theme.bold(details.name);
					case "list":
					case "inspect":
						return preview(text, options.expanded, theme);
				}
			}),
	});
}

// Args may be partial while the call streams in.
function renderManageCall({ request }: Static<typeof ManageParams>, theme: Theme): Text {
	const title = `manage_subagents ${request?.action ?? ""}`.trim();
	switch (request?.action) {
		case "inspect": {
			let detail: string | undefined;
			if (request.includeResult) detail = "result";
			else if (request.tailLines) detail = `last ${request.tailLines} lines`;
			return callLine(theme, title, request.name, detail);
		}
		case "message":
			return callLine(theme, title, request.name, request.message);
		case "wait":
			return callLine(
				theme,
				title,
				request.names?.join(", ") || "all running",
				request.timeoutMs ? `timeout ${formatDuration(request.timeoutMs)}` : undefined,
			);
		case "stop":
			return callLine(theme, title, request.name);
		default:
			return callLine(theme, title, "");
	}
}

function inspectText(worker: Worker, request: InspectRequest): string {
	const { session } = worker;
	const stats = worker.stats();
	const lines = [
		`Name: ${worker.name}`,
		`Status: ${worker.status}`,
		`Run: ${worker.runId || "(none yet)"}`,
		`Model: ${worker.info.modelLabel}`,
		`Thinking: ${session.thinkingLevel}`,
		`Working directory: ${worker.info.cwd}`,
		"Model/auth runtime: independent, using configured credentials and provider discovery",
		`Tools: ${listOrNone(session.getActiveToolNames())}`,
		`Callable tools: ${listOrNone(session.getCallableToolNames())}`,
		`Missing requested tools: ${listOrNone(worker.missingTools())}`,
		...worker.info.warnings.map((warning) => `Warning: ${warning}`),
		`Task: ${worker.task || "(idle)"}`,
		`Latest: ${worker.activity() || "(no output yet)"}`,
		`Turns: ${stats.turns}`,
		`Tool uses: ${stats.toolUses}`,
		`Session file: ${session.sessionManager.getSessionFile() || "(none)"}`,
		...(worker.error ? [`Error: ${worker.error}`] : []),
	];
	if (request.includeResult) lines.push("", ...resultSection(worker, request, stats.outcome));
	if (request.tailLines) lines.push(...transcriptTail(worker, request.tailLines));
	return lines.join("\n");
}

function resultSection(worker: Worker, request: InspectRequest, outcome: string): string[] {
	if (request.runId !== undefined && request.runId !== worker.runId)
		throw new Error(
			`Run ${request.runId} is not ${worker.name}'s latest run (${worker.runId || "none"}). Earlier output remains in its report card and session file.`,
		);
	const page = resultPage(outcome, request.resultOffset);
	return [
		`Result characters ${page.offset} to ${page.offset + page.content.length} of ${page.totalChars}:`,
		page.content || "(no result)",
		...(page.nextOffset === undefined
			? []
			: [
					`Continue with manage_subagents request: { action: "inspect", name: "${worker.name}", includeResult: true, runId: ${worker.runId}, resultOffset: ${page.nextOffset} }.`,
				]),
	];
}

function transcriptTail(worker: Worker, maxLines: number): string[] {
	const transcript = worker.session.sessionManager
		.getBranch()
		.flatMap(sessionEntryToContextMessages)
		.flatMap((message) => {
			if (message.role !== "user" && message.role !== "assistant") return [];
			const text = textOf(message.content);
			const calls =
				message.role === "assistant"
					? message.content.flatMap((part) =>
							part.type === "toolCall" ? [`[tool] ${part.name} ${summarizeArgs(part.arguments)}`.trim()] : [],
						)
					: [];
			return [...(text ? [`[${message.role}] ${text}`] : []), ...calls];
		})
		.join("\n");
	const tail = truncateTail(transcript, { maxLines, maxBytes: DEFAULT_MAX_BYTES });
	return tail.content
		? ["", `Recent transcript (last ${tail.outputLines} of ${tail.totalLines} lines):`, tail.content]
		: [];
}

function preview(text: string, expanded: boolean, theme: Theme, maxLines = 5): string {
	if (expanded) return text;
	const lines = text.split("\n");
	const shown = lines.slice(0, maxLines).map((line) => clip(line, 200));
	const more = lines.length - shown.length;
	return [...shown, ...(more > 0 ? [theme.fg("muted", `… (${more} more lines)`)] : [])].join("\n");
}

function callLine(theme: Theme, tool: string, subject: string, detail?: string): Text {
	const target = subject ? ` ${theme.fg("accent", subject)}` : "";
	const suffix = detail ? theme.fg("dim", " — ") + theme.fg("muted", clip(oneLine(detail), 60)) : "";
	return new Text(`${theme.fg("toolTitle", theme.bold(tool))}${target}${suffix}`, 0, 0);
}

function resultLine<D>(
	output: AgentToolResult<D>,
	options: ToolRenderResultOptions,
	theme: Theme,
	context: { isError: boolean },
	summary: (text: string) => string,
): Text {
	const text = output.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
	if (context.isError) return new Text(theme.fg("error", text), 0, 0);
	if (options.isPartial) return new Text(theme.fg("muted", text), 0, 0);
	return new Text(summary(text), 0, 0);
}
