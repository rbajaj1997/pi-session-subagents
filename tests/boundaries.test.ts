import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxProvider } from "@earendil-works/pi-ai";
import { closeWorkerSession, resolveModel } from "../src/session";
import { resultPage } from "../src/text";
import { Worker } from "../src/worker";
import { setup } from "./helpers/pi";

test("an exact-size result and a past-end offset have no continuation", () => {
	const full = "x".repeat(12_000);
	assert.deepEqual(resultPage(full), { content: full, offset: 0, nextOffset: undefined, totalChars: 12_000 });
	assert.deepEqual(resultPage("short", 1000), { content: "", offset: 5, nextOffset: undefined, totalChars: 5 });
});

test("with no parent model, selection falls back to the first available model, or fails with no models", () => {
	const { models } = fauxProvider({ models: [{ id: "first" }, { id: "second" }] });
	assert.equal(resolveModel(undefined, models, undefined).id, "first");
	assert.throws(() => resolveModel(undefined, [], undefined), /No model available/);
});

test("a rejected worker prompt reports an error instead of a successful empty result", async (t) => {
	const { session } = await setup(t);
	t.mock.method(session, "prompt", async () => {
		throw new Error("Authentication failed.");
	});
	const outcome = Promise.withResolvers<string>();
	const worker = new Worker(
		"scout",
		session,
		{ modelLabel: "scripted-parent/host", cwd: session.sessionManager.getCwd(), requestedTools: [], warnings: [] },
		(ended) => outcome.resolve(ended.error),
	);
	worker.start("Do the work.");
	assert.equal(await outcome.promise, "Authentication failed.");
	assert.equal(worker.status, "error");
});

test("closing still disposes the session and waits for credentials if the shutdown dispatcher throws", async (t) => {
	const { session } = await setup(t);
	const writes = Promise.withResolvers<void>();
	const settling = Promise.withResolvers<void>();
	const failure = new Error("Shutdown dispatch failed.");
	const dispatch = t.mock.method(session.extensionRunner, "emit", async () => {
		throw failure;
	});
	const dispose = t.mock.method(session, "dispose");
	const credentials = t.mock.method(session.modelRuntime, "settleCredentialWrites", () => {
		settling.resolve();
		return writes.promise;
	});
	let rejected = false;
	const closing = assert.rejects(closeWorkerSession(session), (error) => {
		rejected = true;
		return error === failure;
	});
	try {
		await settling.promise;
		assert.equal(dispose.mock.callCount(), 1);
		assert.equal(rejected, false);
	} finally {
		writes.resolve();
		await closing;
		dispatch.mock.restore();
		credentials.mock.restore();
	}
});

test("stopping waits for pending credential writes even after worker shutdown has been dispatched", async (t) => {
	const { session, cwd } = await setup(t);
	const waiting = Promise.withResolvers<void>();
	const written = Promise.withResolvers<void>();
	const credentials = t.mock.method(session.modelRuntime, "settleCredentialWrites", () => {
		waiting.resolve();
		return written.promise;
	});
	const worker = new Worker(
		"scout",
		session,
		{ modelLabel: "scripted-parent/host", cwd, requestedTools: [], warnings: [] },
		() => assert.fail("Stop should not report"),
	);
	let stopped = false;
	const closing = worker.close().then(() => {
		stopped = true;
	});
	try {
		await waiting.promise;
		assert.equal(stopped, false);
	} finally {
		written.resolve();
		await closing;
		credentials.mock.restore();
	}
	assert.equal(stopped, true);
});
