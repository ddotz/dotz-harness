import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import orchestratorGuard from "../../extensions/orchestrator-guard.ts";

type Fields = Record<string, unknown>;
type Handler = (event: Fields, ctx: Fields) => unknown;

const HOURS_131 = 472_209_000;
const ENV_KEYS = ["ORCH_GUARD_STATE_DIR", "ORCH_GUARD_LOG_DIR"] as const;

interface FakeTimer {
	fn: () => void;
	ms: number;
}

let saved: Record<string, string | undefined> = {};
let sandbox = "";
let timers: FakeTimer[] = [];
const realSetTimeout = globalThis.setTimeout;

beforeEach(() => {
	saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	sandbox = mkdtempSync(join(tmpdir(), "og-usage-wait-"));
	process.env.ORCH_GUARD_STATE_DIR = join(sandbox, "state");
	process.env.ORCH_GUARD_LOG_DIR = join(sandbox, "logs");
	timers = [];
	globalThis.setTimeout = ((fn: () => void, ms?: number) => {
		timers.push({ fn, ms: ms ?? 0 });
		return { unref() {} };
	}) as unknown as typeof setTimeout;
});

afterEach(() => {
	globalThis.setTimeout = realSetTimeout;
	for (const key of ENV_KEYS) {
		const value = saved[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(sandbox, { recursive: true, force: true });
});

function loadGuard() {
	const handlers = new Map<string, Handler[]>();
	orchestratorGuard({
		setLabel() {},
		on(name: string, handler: Handler) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		registerCommand() {},
		sendMessage() {},
		sendUserMessage() {},
	});
	return async (name: string, event: Fields, ctx: Fields) => {
		for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
	};
}

function sessionOf(kind: "main" | "sub", id: string) {
	const aborts: number[] = [];
	const ctx: Fields = { agent: { kind, id }, abort: () => aborts.push(Date.now()) };
	return { ctx, aborts };
}

const retryStart = (delayMs: number): Fields => ({ attempt: 1, maxAttempts: 10, delayMs, errorMessage: "429 rate_limit_error" });
const fireTimers = () => {
	const due = timers;
	timers = [];
	for (const timer of due) timer.fn();
};

describe("usage-reset wait guard", () => {
	test("a worker hit by a 131 h usage wait is aborted once, right after the sleep starts", async () => {
		const emit = loadGuard();
		const worker = sessionOf("sub", "W1");
		await emit("auto_retry_start", retryStart(HOURS_131), worker.ctx);
		expect(worker.aborts).toHaveLength(0);
		expect(timers.map(timer => timer.ms)).toEqual([0]);
		fireTimers();
		expect(worker.aborts).toHaveLength(1);
	});

	test("a worker with an ordinary 8 s backoff keeps retrying", async () => {
		const emit = loadGuard();
		const worker = sessionOf("sub", "W1");
		await emit("auto_retry_start", retryStart(8_000), worker.ctx);
		fireTimers();
		expect(worker.aborts).toHaveLength(0);
	});

	test("a main session's long wait is left to the owner: the guard never aborts it (an abort cancels the done gate's session_stop signal)", async () => {
		const emit = loadGuard();
		const main = sessionOf("main", "M1");
		await emit("auto_retry_start", retryStart(HOURS_131), main.ctx);
		fireTimers();
		expect(main.aborts).toHaveLength(0);
	});
});
