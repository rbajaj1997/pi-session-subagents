import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";

export const RESULT_PAGE_CHARS = 12_000;

type Content = AssistantMessage["content"] | UserMessage["content"];

export const clip = (text: string, max = 140): string => (text.length > max ? `${text.slice(0, max - 3)}...` : text);
export const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
export const shortModel = (label: string): string => label.split("/").at(-1) ?? label;
export const formatDuration = (ms: number): string => `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function textOf(content: Content | undefined): string {
	if (typeof content === "string") return content.trim();
	return (content ?? [])
		.flatMap((part) => (part.type === "text" ? [part.text] : []))
		.join("\n")
		.trim();
}

export function summarizeArgs(args: unknown): string {
	if (typeof args !== "object" || args === null) return "";
	const { path, command, pattern } = args as Record<string, unknown>;
	const summary = [path, command, pattern].find((value) => typeof value === "string");
	return clip(oneLine(typeof summary === "string" ? summary : JSON.stringify(args)), 70);
}

export interface ResultPage {
	content: string;
	offset: number;
	nextOffset: number | undefined;
	totalChars: number;
}

/** Pages by UTF-16 code units without splitting a surrogate pair. */
export function resultPage(text: string, offset = 0): ResultPage {
	const start = Math.min(Math.max(0, offset), text.length);
	let end = Math.min(start + RESULT_PAGE_CHARS, text.length);
	const last = text.charCodeAt(end - 1);
	if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
	return {
		content: text.slice(start, end),
		offset: start,
		nextOffset: end < text.length ? end : undefined,
		totalChars: text.length,
	};
}
