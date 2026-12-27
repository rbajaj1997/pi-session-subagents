import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerReports } from "./report";
import { Roster } from "./roster";
import { isSubagentTool, subagentTools, TOOL_NAMES } from "./tools";
import { openInspector } from "./ui/conversation-viewer";

const packageDir = dirname(dirname(fileURLToPath(import.meta.url)));

// Orca and T3 Code have their own agent UIs, so the extension stays off in their chats and terminals.
const insideOrcaOrT3Code = (env: NodeJS.ProcessEnv): boolean =>
	Boolean(env.ORCA_STRUCTURED_SESSION || env.ORCA_PANE_KEY || env.T3CODE_THREAD_ID || env.TERM_PROGRAM === "t3code");

export default function (pi: ExtensionAPI): void {
	if (insideOrcaOrT3Code(process.env)) return;
	const roster = new Roster(pi, registerReports(pi));
	const setToolsEnabled = (enabled: boolean): void => {
		const others = pi.getActiveTools().filter((name) => !isSubagentTool(name));
		pi.setActiveTools(enabled ? [...others, ...TOOL_NAMES] : others);
	};

	// Register via resources_discover (not package.json pi.skills) so workers skip it when this extension is filtered out.
	pi.on("resources_discover", () => ({ skillPaths: [join(packageDir, "skills")] }));
	pi.on("session_start", async (event, ctx) => roster.attach(ctx, event.reason === "reload"));
	pi.on("session_shutdown", () => roster.dispose());
	for (const tool of subagentTools(roster)) pi.registerTool(tool);

	pi.registerCommand("subagents:inspect", {
		description: "Inspect subagents in a live read-only overlay",
		getArgumentCompletions: (prefix) => {
			const items = roster
				.list()
				.filter((worker) => worker.name.startsWith(prefix))
				.map((worker) => ({ value: worker.name, label: `${worker.name} [${worker.status}]` }));
			return items.length > 0 ? items : null;
		},
		handler: (args, ctx) => openInspector(ctx, roster.list(), args),
	});

	pi.registerCommand("subagents", {
		description:
			"Use 'off' to stop all workers and disable subagent tools, 'on' to re-enable them, or pass a request to ensure they are enabled and send it",
		handler: async (args, ctx) => {
			const notify = (message: string): void => {
				if (ctx.hasUI) ctx.ui.notify(message, "info");
			};
			const request = args.trim();
			if (!request) return notify("Usage: /subagents off, /subagents on, or /subagents <request>");
			if (request.toLowerCase() === "off") {
				try {
					await roster.stopAll();
				} finally {
					await ctx.waitForIdle();
					setToolsEnabled(false);
				}
				return notify("All subagents stopped and subagent tools disabled.");
			}
			await ctx.waitForIdle();
			if (!TOOL_NAMES.every((name) => pi.getActiveTools().includes(name))) {
				setToolsEnabled(true);
				notify("Subagent tools on. Use /subagents off to stop all workers and disable the tools.");
			}
			// waitForIdle can resolve while the parent is still finishing its turn, so queue rather than start.
			if (request.toLowerCase() !== "on") await pi.sendUserMessage(request, { deliverAs: "followUp" });
		},
	});
}
