import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { clip } from "../text";
import type { Worker } from "../worker";

const ROOT_ID = "subagents";
const MAX_RECORDS = 60;

export interface ChildStatus {
	sync(workers: readonly Worker[]): void;
	dispose(): void;
}

const osc = (...pairs: string[]): string => `\x1b]7501;${pairs.join(":")}\x1b\\`;
const base64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

/**
 * Reports running workers as OSC 7501 child records `subagents/<name>`. Pi owns the parent record.
 * Worker names are already valid id segments (see Roster.uniqueName).
 */
export function childStatus(ctx: ExtensionContext): ChildStatus {
	const enabled =
		ctx.mode === "tui" &&
		process.stdout.isTTY &&
		process.env.TERM !== "dumb" &&
		process.env.PI_PROGRAM_STATUS !== "0";
	const sent = new Map<string, string>();
	const write = (sequence: string): void => {
		process.stdout.write(sequence);
	};
	// Terminals drop child records while Pi is suspended.
	const replay = (): void => {
		for (const sequence of sent.values()) write(sequence);
	};
	if (enabled) process.on("SIGCONT", replay);

	return {
		sync(workers) {
			if (!enabled) return;
			const records = new Map(
				workers
					.filter((worker) => worker.status === "running")
					.slice(0, MAX_RECORDS)
					.map((worker): [string, string] => {
						const id = `${ROOT_ID}/${worker.name}`;
						const message = worker.pendingToolNames().join(", ") || "working";
						return [
							id,
							osc(
								"state=working",
								`id=${id}`,
								"app=pi-subagents",
								`title=${base64(worker.name)}`,
								`msg=${base64(clip(message, 2000))}`,
							),
						];
					}),
			);
			for (const id of sent.keys()) {
				if (records.has(id)) continue;
				write(osc("state=clear", `id=${id}`));
				sent.delete(id);
			}
			for (const [id, sequence] of records) {
				if (sent.get(id) === sequence) continue;
				write(sequence);
				sent.set(id, sequence);
			}
		},
		dispose() {
			process.off("SIGCONT", replay);
			if (sent.size > 0) write(osc("state=clear", `id=${ROOT_ID}`));
			sent.clear();
		},
	};
}
