import {
	type ExtensionAPI,
	type ExtensionContext,
	getMarkdownTheme,
	type MessageRenderOptions,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text, TruncatedText } from "@earendil-works/pi-tui";
import { clip, oneLine, resultPage } from "./text";
import type { Worker } from "./worker";

const MESSAGE_TYPE = "subagent-report";

export interface SubagentReport {
	agent: string;
	runId: number;
	task: string;
	status: "done" | "error";
	outcome: string;
	error: string;
	sessionPath: string | undefined;
}

export type DeliverReport = (worker: Worker, ctx: ExtensionContext | undefined) => void;

/** Registers the report card and returns the function that sends a finished worker's report to the parent. */
export function registerReports(pi: ExtensionAPI): DeliverReport {
	// Escape in the TUI drops queued custom messages, including unread reports. Keep them until they land.
	const unread = new Map<number, SubagentReport>();

	pi.registerMessageRenderer<SubagentReport>(MESSAGE_TYPE, (message, options, theme) =>
		message.details ? renderCard(message.details, options, theme) : undefined,
	);

	pi.on("message_end", async ({ message }) => {
		if (message.role === "custom" && message.customType === MESSAGE_TYPE)
			unread.delete((message.details as SubagentReport).runId);
	});

	pi.on("agent_settled", async (event, ctx) => {
		if (!event.aborted || ctx.mode !== "tui") return;
		for (const report of unread.values()) pi.sendMessage(reportMessage(report), { deliverAs: "nextTurn" });
		unread.clear();
	});

	return (worker, ctx) => {
		const report = buildReport(worker);
		if (ctx && !ctx.isIdle()) unread.set(report.runId, report);
		pi.sendMessage(reportMessage(report), { deliverAs: "steer", triggerTurn: true });
		if (ctx?.hasUI)
			ctx.ui.notify(`${report.agent} ${report.error ? "failed" : "completed"}`, report.error ? "error" : "info");
	};
}

function renderCard(report: SubagentReport, options: MessageRenderOptions, theme: Theme): Container {
	const [color, icon, verb] =
		report.status === "error" ? (["error", "✗", "failed"] as const) : (["success", "✓", "completed"] as const);
	const outcome = report.outcome || report.error;
	const pad = options.outputPad;
	const hint = options.keyHint("app.tools.expand", options.expanded ? "to collapse" : "to expand");
	const card = new Container();
	card.addChild(new Text(theme.fg(color, `${icon} ${report.agent} ${verb}`) + theme.fg("dim", ` ${hint}`), pad, 0));
	card.addChild(new TruncatedText(theme.fg("muted", `Task: ${oneLine(report.task)}`), pad, 0));
	card.addChild(
		options.expanded
			? new Markdown(outcome, pad, 0, getMarkdownTheme())
			: new TruncatedText(oneLine(outcome), pad, 0),
	);
	if (report.error && outcome !== report.error) card.addChild(new Text(theme.fg("error", report.error), pad, 0));
	if (report.sessionPath)
		card.addChild(new TruncatedText(theme.fg("dim", `Session: pi --session ${report.sessionPath}`), pad, 0));
	return card;
}

function buildReport(worker: Worker): SubagentReport {
	return {
		agent: worker.name,
		runId: worker.runId,
		task: worker.task,
		status: worker.error ? "error" : "done",
		outcome: worker.stats().outcome,
		error: worker.error,
		sessionPath: worker.session.sessionManager.getSessionFile(),
	};
}

function reportMessage(report: SubagentReport) {
	const page = resultPage(report.outcome);
	const truncated = page.nextOffset !== undefined;
	return {
		customType: MESSAGE_TYPE,
		display: true,
		details: report,
		content: JSON.stringify({
			agent: report.agent,
			runId: report.runId,
			status: report.status,
			task: clip(report.task, 1_000),
			result: page.content,
			error: report.error ? clip(report.error, 2_000) : undefined,
			truncated,
			nextResultOffset: page.nextOffset,
			sessionPath: report.sessionPath,
			readMore: truncated
				? 'Use manage_subagents with request: { action: "inspect", name: "<agent>", includeResult: true, runId: <runId>, resultOffset: <nextResultOffset> }.'
				: undefined,
		}),
	};
}
