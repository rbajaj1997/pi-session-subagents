import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isSubagentTool, TOOL_NAMES } from "./copy";
import { registerReportDelivery } from "./report";
import { Roster } from "./roster";
import { subagentTools } from "./tools";
import { openInspector } from "./ui/conversation-viewer";

const packageDir = dirname(dirname(fileURLToPath(import.meta.url)));

export default function (pi: ExtensionAPI) {
	const roster = new Roster(pi);

	function setEnabled(enabled: boolean): void {
		const others = pi.getActiveTools().filter((name) => !isSubagentTool(name));
		pi.setActiveTools(enabled ? [...others, ...TOOL_NAMES] : others);
	}

	// Register via resources_discover (not package.json pi.skills) so workers skip it when this extension is filtered out.
	pi.on("resources_discover", () => ({ skillPaths: [join(packageDir, "skills")] }));

	for (const tool of subagentTools(roster)) pi.registerTool(tool);
	registerReportDelivery(pi, roster.reports);

	pi.registerCommand("subagents:inspect", {
		description: "Inspect subagents in a live read-only overlay",
		getArgumentCompletions: (prefix) => roster.completions(prefix),
		handler: (args, ctx) => openInspector(ctx, roster.list(), args),
	});

	pi.registerCommand("subagents", {
		description:
			"Use 'off' to stop all workers and disable subagent tools, 'on' to re-enable them, or pass a request to ensure they are enabled and send it",
		handler: async (args, ctx) => {
			const request = args?.trim() || "";
			if (!request) {
				if (ctx.hasUI) ctx.ui.notify("Usage: /subagents off, /subagents on, or /subagents <request>", "info");
				return;
			}
			const command = request.toLowerCase();
			if (command === "off") {
				try {
					await roster.stopAll();
				} finally {
					await ctx.waitForIdle();
					setEnabled(false);
				}
				if (ctx.hasUI) ctx.ui.notify("All subagents stopped and subagent tools disabled.", "info");
				return;
			}
			await ctx.waitForIdle();
			const active = pi.getActiveTools();
			if (!TOOL_NAMES.every((name) => active.includes(name))) {
				setEnabled(true);
				if (ctx.hasUI)
					ctx.ui.notify(
						"Subagent tools on. Use /subagents off to stop all workers and disable the tools.",
						"info",
					);
			}
			if (command !== "on") pi.sendUserMessage(request);
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		roster.attach(ctx);
	});

	pi.on("session_shutdown", async () => {
		await roster.dispose();
	});
}
