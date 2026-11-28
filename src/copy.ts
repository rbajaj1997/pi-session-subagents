interface ToolCopy {
	label: string;
	description: string;
	promptGuidelines: string[];
}

export const TOOL_COPY = {
	spawn_subagent: {
		label: "Spawn Subagent",
		description:
			"Create a session-scoped worker with its own context. Pass task to start it immediately, or omit task to leave it idle.",
		promptGuidelines: ["Only call spawn_subagent when the user asks to delegate work or create workers."],
	},
	manage_subagents: {
		label: "Manage Subagents",
		description: "Manage existing session subagents: list, inspect, message, wait, or stop.",
		promptGuidelines: [
			"Worker completion reports arrive automatically; only use manage_subagents with action wait when you need results now or the user asks you to wait.",
		],
	},
} satisfies Record<string, ToolCopy>;

export type ToolName = keyof typeof TOOL_COPY;
export const TOOL_NAMES = Object.keys(TOOL_COPY) as ToolName[];
export const isSubagentTool = (name: string): name is ToolName => (TOOL_NAMES as string[]).includes(name);

export const WORKER_SYSTEM_PROMPT = [
	"You are a session-scoped worker subagent created by a parent pi session.",
	"",
	"Important rules:",
	"- You have your own isolated context window and conversation history.",
	"- Do not assume access to the parent agent's hidden reasoning or other subagents' context.",
	"- Focus only on the current delegated task.",
	"- If you receive a later instruction, treat it as a continuation or steering update from the parent.",
	"- When you finish, end with a concise final answer describing the result.",
].join("\n");

export const LATE_STEER_TURN_MESSAGE = "The parent sent another instruction as you finished.";

export const READ_MORE_HINT =
	'Use manage_subagents with request: { action: "inspect", name: "<agent>", includeResult: true, runId: <runId>, resultOffset: <nextResultOffset> }.';

export function timeoutMessage(duration: string): string {
	return `Timed out after ${duration}. Its conversation is intact; send a follow-up with manage_subagents (action: "message") to continue.`;
}
