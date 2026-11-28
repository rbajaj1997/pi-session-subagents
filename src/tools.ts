import type { AgentToolResult, AgentToolUpdateCallback, ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	DEFAULT_MAX_BYTES,
	defineTool,
	sessionEntryToContextMessages,
	type Theme,
	type ToolDefinition,
	type ToolRenderResultOptions,
	truncateTail,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { type TSchema, Type } from "typebox";
import { TOOL_COPY, type ToolName } from "./copy";
import type { Roster } from "./roster";
import { clip, formatDuration, getResultPage, messageText, shortModelLabel, summarizeToolArgs } from "./text";
import type { Worker, WorkerStatus } from "./worker";

const THINKING_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

// Plain single-value string enum so every provider accepts the discriminator without const rewriting.
function actionLiteral<A extends string>(action: A) {
	return Type.Unsafe<A>({ type: "string", enum: [action] });
}

const ManageRequestSchema = Type.Union([
	Type.Object({ action: actionLiteral("list") }),
	Type.Object({
		action: actionLiteral("inspect"),
		name: Type.String({ description: "Worker name" }),
		tailLines: Type.Optional(Type.Integer({ minimum: 1, description: "Recent transcript lines, up to 50KB" })),
		includeResult: Type.Optional(Type.Boolean({ description: "Include a page of the latest result" })),
		runId: Type.Optional(Type.Integer({ minimum: 1, description: "Expected run id from the report" })),
		resultOffset: Type.Optional(Type.Integer({ minimum: 0, description: "Character offset into the result" })),
	}),
	Type.Object({
		action: actionLiteral("message"),
		name: Type.String({ description: "Worker name" }),
		message: Type.String({ description: "Instruction to send" }),
		timeoutMs: Type.Optional(Type.Integer({ minimum: 1, description: "Deadline in ms when starting a task" })),
	}),
	Type.Object({
		action: actionLiteral("wait"),
		names: Type.Optional(Type.Array(Type.String(), { description: "Worker names; defaults to all running" })),
		timeoutMs: Type.Optional(Type.Integer({ minimum: 1, description: "Stop waiting after this many ms" })),
	}),
	Type.Object({
		action: actionLiteral("stop"),
		name: Type.String({ description: "Worker name" }),
	}),
]);

type ManageDetails =
	| { action: "list" }
	| { action: "inspect"; name: string; status: WorkerStatus; runId: number }
	| { action: "message"; name: string; mode: "steer" | "start" | "handled" }
	| { action: "wait"; waiting: string[] }
	| { action: "stop"; name: string };

function tool<P extends TSchema, D>(
	name: ToolName,
	definition: Omit<ToolDefinition<P, D>, "name" | "label" | "description" | "promptGuidelines">,
) {
	return defineTool<P, D>({ ...definition, ...TOOL_COPY[name], name });
}

export function subagentTools(roster: Roster) {
	return [
		tool("spawn_subagent", {
			parameters: Type.Object({
				name: Type.Optional(Type.String({ description: "Short worker name. Defaults to 'worker'." })),
				task: Type.Optional(Type.String({ description: "Initial task. Omit to create an idle worker." })),
				model: Type.Optional(Type.String({ description: "Fuzzy model query or provider/id." })),
				cwd: Type.Optional(Type.String({ description: "Working directory. Defaults to yours." })),
				tools: Type.Optional(
					Type.Array(Type.String(), { description: "Subset of your active tools. Defaults to all of them." }),
				),
				// A plain string enum, which every provider accepts. pi-ai's StringEnum is untyped for TypeBox.
				thinking: Type.Optional(
					Type.Unsafe<ThinkingLevel>({
						type: "string",
						enum: THINKING_LEVELS,
						description: "Thinking level. Defaults to yours.",
					}),
				),
				timeoutMs: Type.Optional(Type.Integer({ minimum: 1, description: "Deadline in ms for the initial task." })),
			}),
			async execute(_id, params, signal, _onUpdate: unknown, ctx) {
				const worker = await roster.spawn(params, ctx, signal);
				const capabilities = worker.capabilities();
				const thinking = worker.session.thinkingLevel;
				const model = worker.info.modelLabel;
				const summary = worker.task
					? `Spawned ${worker.name} (${model}, thinking ${thinking}) and started: ${worker.task}`
					: `Spawned ${worker.name} (${model}, thinking ${thinking}), idle and ready. No model call made.`;
				return {
					content: [
						{
							type: "text",
							text: [
								summary,
								"Model/auth runtime: independent. Parent-only runtime overrides are not inherited.",
								`Enabled tools: ${capabilities.enabledTools.join(", ") || "(none)"}`,
								...(capabilities.missingTools.length
									? [`Missing requested tools: ${capabilities.missingTools.join(", ")}`]
									: []),
								...capabilities.warnings.map((warning) => `Warning: ${warning}`),
							].join("\n"),
						},
					],
					details: {
						name: worker.name,
						model,
						thinking,
						cwd: worker.info.cwd,
						task: worker.task,
						missingTools: capabilities.missingTools,
						warnings: capabilities.warnings,
					},
				};
			},
			renderCall: (args, theme) =>
				callLine(theme, "spawn_subagent", args.name || args.model || "worker", args.task?.trim() || "(idle)"),
			renderResult: (result, options, theme, context) =>
				resultLine(result, options, theme, context, () => {
					const { name, model, thinking, task, missingTools, warnings } = result.details;
					return [
						theme.fg("success", "✓ ") +
							theme.bold(name) +
							theme.fg("muted", ` · ${shortModelLabel(model)} · ${thinking} · ${task ? "started" : "idle"}`),
						...(missingTools.length ? [theme.fg("warning", `Missing tools: ${missingTools.join(", ")}`)] : []),
						...warnings.map((warning) => theme.fg("warning", warning)),
					].join("\n");
				}),
		}),

		tool("manage_subagents", {
			parameters: Type.Object({
				request: ManageRequestSchema,
			}),
			async execute(
				_id,
				params,
				signal,
				onUpdate: AgentToolUpdateCallback<ManageDetails> | undefined,
			): Promise<AgentToolResult<ManageDetails>> {
				const { request } = params;
				switch (request.action) {
					case "list": {
						const workers = roster.list();
						const text = workers.length
							? workers
									.map(
										(worker) =>
											`${worker.name} [${worker.status} · ${shortModelLabel(worker.info.modelLabel)}] — ${clip(worker.task || "(idle)", 90)}`,
									)
									.join("\n")
							: "No subagents.";
						return { content: [{ type: "text", text }], details: { action: "list" } };
					}
					case "inspect": {
						const worker = roster.find(request.name);
						return {
							content: [{ type: "text", text: inspectText(worker, request) }],
							details: { action: "inspect", name: worker.name, status: worker.status, runId: worker.runId },
						};
					}
					case "message": {
						const { worker, mode } = await roster.message(request.name, request.message, request.timeoutMs);
						const verb =
							mode === "steer"
								? "Steered"
								: mode === "start"
									? "Started"
									: "An input handler in the worker consumed the message for";
						return {
							content: [{ type: "text", text: `${verb} ${worker.name}: ${request.message}` }],
							details: { action: "message", name: worker.name, mode },
						};
					}
					case "wait": {
						const waitUpdate: AgentToolUpdateCallback<{ waiting: string[] }> | undefined = onUpdate
							? (update) =>
									onUpdate({
										content: update.content,
										details: { action: "wait", waiting: update.details.waiting },
									})
							: undefined;
						const waiting = (await roster.waitFor(request.names, request.timeoutMs, signal, waitUpdate)).map(
							(worker) => worker.name,
						);
						const text = waiting.length
							? `Stopped waiting after ${formatDuration(request.timeoutMs ?? 0)}. Still running: ${waiting.join(", ")}.`
							: "All awaited subagents have finished.";
						return { content: [{ type: "text", text }], details: { action: "wait", waiting } };
					}
					case "stop": {
						const worker = await roster.stop(request.name);
						return {
							content: [{ type: "text", text: `Stopped and removed ${worker.name}.` }],
							details: { action: "stop", name: worker.name },
						};
					}
				}
			},
			renderCall: (args, theme) => {
				const request = args.request;
				switch (request?.action) {
					case "list":
						return callLine(theme, "manage_subagents", "list");
					case "inspect":
						return callLine(
							theme,
							"manage_subagents inspect",
							request.name || "",
							request.includeResult
								? "result"
								: request.tailLines
									? `last ${request.tailLines} lines`
									: undefined,
						);
					case "message":
						return callLine(theme, "manage_subagents message", request.name || "", request.message);
					case "wait":
						return callLine(
							theme,
							"manage_subagents wait",
							request.names?.join(", ") || "all running",
							request.timeoutMs ? `timeout ${formatDuration(request.timeoutMs)}` : undefined,
						);
					case "stop":
						return callLine(theme, "manage_subagents stop", request.name || "");
					default:
						return new Text(theme.fg("toolTitle", theme.bold("manage_subagents")), 0, 0);
				}
			},
			renderResult: (result, options, theme, context) =>
				resultLine(result, options, theme, context, (text) => {
					switch (result.details.action) {
						case "message": {
							const { name, mode } = result.details;
							return (
								theme.fg(
									"success",
									mode === "steer" ? "↪ steered " : mode === "start" ? "▶ started " : "✓ handled by ",
								) + theme.bold(name)
							);
						}
						case "wait":
							return result.details.waiting.length
								? theme.fg("warning", `… still running: ${result.details.waiting.join(", ")}`)
								: theme.fg("success", "✓ all finished");
						case "stop":
							return theme.fg("muted", "■ removed ") + theme.bold(result.details.name);
						default:
							return previewLines(text, options.expanded, theme);
					}
				}),
		}),
	];
}

function inspectText(
	worker: Worker,
	options: { tailLines?: number; includeResult?: boolean; resultOffset?: number; runId?: number },
): string {
	const capabilities = worker.capabilities();
	const stats = worker.stats();
	const lines = [
		`Name: ${worker.name}`,
		`Status: ${worker.status}`,
		`Run: ${worker.runId || "(none yet)"}`,
		`Model: ${worker.info.modelLabel}`,
		`Thinking: ${worker.session.thinkingLevel}`,
		`Working directory: ${worker.info.cwd}`,
		"Model/auth runtime: independent, using configured credentials and provider discovery",
		`Tools: ${capabilities.enabledTools.join(", ") || "(none)"}`,
		`Callable tools: ${capabilities.callableTools.join(", ") || "(none)"}`,
		`Missing requested tools: ${capabilities.missingTools.join(", ") || "(none)"}`,
		...capabilities.warnings.map((warning) => `Warning: ${warning}`),
		`Task: ${worker.task || "(idle)"}`,
		`Latest: ${worker.activity() || "(no output yet)"}`,
		`Turns: ${stats.turns}`,
		`Tool uses: ${stats.toolUses}`,
		`Session file: ${worker.session.sessionManager.getSessionFile() || "(none)"}`,
		...(worker.error ? [`Error: ${worker.error}`] : []),
	];
	if (options.includeResult) {
		if (options.runId !== undefined && options.runId !== worker.runId) {
			throw new Error(
				`Run ${options.runId} is not ${worker.name}'s latest run (${worker.runId || "none"}). Earlier output remains in its report card and session file.`,
			);
		}
		const page = getResultPage(stats.outcome, options.resultOffset);
		lines.push(
			"",
			`Result characters ${page.offset} to ${page.offset + page.content.length} of ${page.totalChars}:`,
			page.content || "(no result)",
		);
		if (page.nextOffset !== undefined)
			lines.push(
				`Continue with manage_subagents request: { action: "inspect", name: "${worker.name}", includeResult: true, runId: ${worker.runId}, resultOffset: ${page.nextOffset} }.`,
			);
	}
	if (options.tailLines) {
		const transcript = worker.session.sessionManager
			.getBranch()
			.flatMap(sessionEntryToContextMessages)
			.flatMap((message) => {
				if (message.role === "user") {
					const text =
						typeof message.content === "string"
							? message.content
							: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
					return text.trim() ? [`[user] ${text}`] : [];
				}
				if (message.role !== "assistant") return [];
				const text = messageText(message);
				return [
					...(text ? [`[assistant] ${text}`] : []),
					...message.content.flatMap((part) =>
						part.type === "toolCall" ? [`[tool] ${part.name} ${summarizeToolArgs(part.arguments)}`.trim()] : [],
					),
				];
			})
			.join("\n");
		const tail = truncateTail(transcript, { maxLines: options.tailLines, maxBytes: DEFAULT_MAX_BYTES });
		if (tail.content)
			lines.push("", `Recent transcript (last ${tail.outputLines} of ${tail.totalLines} lines):`, tail.content);
	}
	return lines.join("\n");
}

function previewLines(text: string, expanded: boolean, theme: Theme, maxLines = 5): string {
	if (expanded) return text;
	const lines = text.split("\n");
	if (lines.length <= maxLines) return lines.map((line) => clip(line, 200)).join("\n");
	const shown = lines
		.slice(0, maxLines)
		.map((line) => clip(line, 200))
		.join("\n");
	return `${shown}\n${theme.fg("muted", `… (${lines.length - maxLines} more lines)`)}`;
}

function callLine(theme: Theme, tool: string, subject: string, detail?: string): Text {
	const target = subject ? ` ${theme.fg("accent", subject)}` : "";
	const suffix = detail ? theme.fg("dim", " — ") + theme.fg("muted", clip(detail.replace(/\s+/g, " "), 60)) : "";
	return new Text(`${theme.fg("toolTitle", theme.bold(tool))}${target}${suffix}`, 0, 0);
}

function resultLine(
	result: AgentToolResult<unknown>,
	options: ToolRenderResultOptions,
	theme: Theme,
	context: { isError: boolean },
	summary: (text: string) => string,
): Text {
	const text = result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
	if (context.isError) return new Text(theme.fg("error", text), 0, 0);
	if (options.isPartial) return new Text(theme.fg("muted", text), 0, 0);
	return new Text(summary(text), 0, 0);
}
