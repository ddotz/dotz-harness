import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import orchestratorGuard from "../../extensions/orchestrator-guard.ts";
import { lastStopReason, LIMIT_OVER_NOTE, LIMIT_WATCH_MS, limitOver, limitWatched, recentlyLifted, TRY_WINDOW_MS, type UsageLimit } from "../guard/limit-lift.ts";

type Fields = Record<string, unknown>;
type Handler = (event: Fields, ctx: Fields) => unknown;

const HOURS_131 = 472_209_000;
const ENV_KEYS = ["ORCH_GUARD_STATE_DIR", "ORCH_GUARD_LOG_DIR", "ORCH_GUARD_OMP_BIN"] as const;

const row = (id: string, remaining: number, tier?: string) => ({
	id,
	scope: tier === undefined ? { provider: "anthropic", windowId: "7d", shared: true } : { provider: "anthropic", windowId: "7d", tier },
	window: { resetsAt: 1795395600000 },
	amount: { used: 100 - remaining, limit: 100, remaining, unit: "percent" },
	status: remaining > 0 ? "ok" : "exhausted",
});
const weekly = (remaining: number) => row("anthropic:7d", remaining);
const fable = (remaining: number) => row("anthropic:7d:fable", remaining, "fable");

describe("limitOver", () => {
	test("an exhausted unscoped window blocks every model", () => {
		for (const model of ["claude-opus-5-5", "claude-fable-5-2", ""]) expect(limitOver([weekly(0), fable(90)], model)).toBe(false);
	});

	test("a spent Fable-tier window blocks a Fable model and not claude-opus-5-5", () => {
		const limits = [weekly(60), fable(0)];
		expect(limitOver(limits, "claude-fable-5-2")).toBe(false);
		expect(limitOver(limits, "claude-opus-5-5")).toBe(true);
	});

	test("a window scoped only by its id (anthropic:7d:fable) follows the same rule", () => {
		const limits: UsageLimit[] = [{ id: "anthropic:7d", amount: { remaining: 60 } }, { id: "anthropic:7d:fable", amount: { remaining: 0 } }];
		expect(limitOver(limits, "claude-fable-5-2")).toBe(false);
		expect(limitOver(limits, "claude-opus-5-5")).toBe(true);
	});

	test("a spent Fable-tier window blocks a Mythos model too, by scope tier and by id alone", () => {
		expect(limitOver([weekly(60), fable(0)], "claude-mythos-5-2")).toBe(false);
		expect(limitOver([{ id: "anthropic:7d", amount: { remaining: 60 } }, { id: "anthropic:7d:fable", amount: { remaining: 0 } }], "claude-mythos-5-2")).toBe(false);
		expect(limitOver([weekly(60), fable(40)], "claude-mythos-5-2")).toBe(true);
	});

	test("an unknown model is blocked by any spent window, as dotz does when the models are unreadable", () => {
		expect(limitOver([weekly(60), fable(0)], "")).toBe(false);
		expect(limitOver([weekly(60), fable(40)], "")).toBe(true);
	});

	test("a tier name may hold several words: only words of 3+ letters other than claude count, and a tier without one applies to every model", () => {
		const sonnet = { id: "anthropic:7d:sonnet", scope: { tier: "Claude Sonnet 5.5" }, amount: { remaining: 0 } };
		expect(limitOver([sonnet], "claude-sonnet-5-5")).toBe(false);
		expect(limitOver([sonnet], "claude-opus-5-5")).toBe(true);
		const bare = { id: "anthropic:7d:x5", scope: { tier: "x5" }, amount: { remaining: 0 } };
		expect(limitOver([bare], "claude-opus-5-5")).toBe(false);
	});

	test("undefined, empty and malformed limits are never over", () => {
		expect(limitOver(undefined, "claude-opus-5-5")).toBe(false);
		expect(limitOver([], "claude-opus-5-5")).toBe(false);
		expect(limitOver([weekly(90), JSON.parse("null")], "claude-opus-5-5")).toBe(false);
	});

	test("every window ok is over; a status other than ok blocks even with percent left", () => {
		expect(limitOver([weekly(90), fable(96)], "claude-fable-5-2")).toBe(true);
		for (const status of ["exhausted", "warning", "unknown"]) expect(limitOver([{ ...weekly(90), status }], "claude-opus-5-5")).toBe(false);
		expect(limitOver([{ id: "anthropic:7d", amount: { remaining: null } }], "claude-opus-5-5")).toBe(true);
	});
});

describe("limitWatched", () => {
	test("a main session is watched for a retry sleep over 5 minutes, never a worker, never a short sleep", () => {
		expect(limitWatched("main", HOURS_131)).toBe(true);
		expect(limitWatched("main", 300_001)).toBe(true);
		expect(limitWatched("main", 300_000)).toBe(false);
		expect(limitWatched("main", 8_000)).toBe(false);
		expect(limitWatched("sub", HOURS_131)).toBe(false);
		for (const delay of [Number.NaN, Number.POSITIVE_INFINITY, "472209000", undefined]) expect(limitWatched("main", delay)).toBe(false);
	});
});

describe("recentlyLifted", () => {
	test("a lift counts for TRY_WINDOW_MS, and never when the clock went back", () => {
		expect(recentlyLifted(undefined, 5_000)).toBe(false);
		expect(recentlyLifted(1_000, 1_000)).toBe(true);
		expect(recentlyLifted(1_000, 1_000 + TRY_WINDOW_MS - 1)).toBe(true);
		expect(recentlyLifted(1_000, 1_000 + TRY_WINDOW_MS)).toBe(false);
		expect(recentlyLifted(1_000, 500)).toBe(false);
	});
});

describe("lastStopReason", () => {
	test("is the stopReason of the last assistant message, skipping what follows it", () => {
		const messages = [
			{ role: "assistant", stopReason: "error" },
			{ role: "user" },
			{ role: "assistant", stopReason: "stop" },
			{ role: "toolResult", stopReason: "error" },
		];
		expect(lastStopReason(messages)).toBe("stop");
		expect(lastStopReason(messages.slice(0, 2))).toBe("error");
	});

	test("is undefined without an assistant message and for anything that is not a list", () => {
		expect(lastStopReason([{ role: "user" }])).toBeUndefined();
		expect(lastStopReason([{ role: "assistant" }])).toBeUndefined();
		expect(lastStopReason([null, 3, "x"])).toBeUndefined();
		for (const value of [undefined, null, "stop", { role: "assistant", stopReason: "stop" }]) expect(lastStopReason(value)).toBeUndefined();
	});
});

interface FakeInterval {
	fn: () => unknown;
	ms: number;
	cleared: boolean;
	unref(): void;
}

let saved: Record<string, string | undefined> = {};
let sandbox = "";
let omp = "";
let callLog = "";
let intervals: FakeInterval[] = [];
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
const realSetTimeout = globalThis.setTimeout;
const realNow = Date.now;

beforeEach(() => {
	saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	sandbox = mkdtempSync(join(tmpdir(), "og-limit-lift-"));
	omp = join(sandbox, "omp");
	callLog = join(sandbox, "calls.log");
	process.env.ORCH_GUARD_STATE_DIR = join(sandbox, "state");
	process.env.ORCH_GUARD_LOG_DIR = join(sandbox, "logs");
	process.env.ORCH_GUARD_OMP_BIN = omp;
	intervals = [];
	globalThis.setInterval = ((fn: () => unknown, ms?: number) => {
		const timer: FakeInterval = { fn, ms: ms ?? 0, cleared: false, unref() {} };
		intervals.push(timer);
		return timer;
	}) as unknown as typeof setInterval;
	globalThis.clearInterval = ((timer: FakeInterval) => {
		timer.cleared = true;
	}) as unknown as typeof clearInterval;
});

afterEach(() => {
	globalThis.setInterval = realSetInterval;
	globalThis.clearInterval = realClearInterval;
	globalThis.setTimeout = realSetTimeout;
	Date.now = realNow;
	for (const key of ENV_KEYS) {
		const value = saved[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(sandbox, { recursive: true, force: true });
});

const usage = (...limits: object[]): string => JSON.stringify({ reports: [{ provider: "anthropic", limits }] });

function writeOmp(output: string | undefined): void {
	const body = output === undefined ? "exit 1" : `case "$1 $2" in "usage invalidate") exit 0;; esac\ncat <<'JSON'\n${output}\nJSON`;
	writeFileSync(omp, `#!/bin/sh\necho "$*" >> "${callLog}"\n${body}\n`);
	chmodSync(omp, 0o755);
}

const calls = (): string[] => (existsSync(callLog) ? readFileSync(callLog, "utf8").split("\n").filter(Boolean) : []);
const live = () => intervals.filter(timer => !timer.cleared);
const tick = async () => void (await Promise.all(live().map(timer => timer.fn())));
const instantTimeouts = () => {
	globalThis.setTimeout = ((fn: () => void) => {
		queueMicrotask(fn);
		return { unref() {} };
	}) as unknown as typeof setTimeout;
};

function loadGuard() {
	const handlers = new Map<string, Handler[]>();
	const log: string[] = [];
	const sent: { message: Fields; options: Fields }[] = [];
	const resumed = Promise.withResolvers<void>();
	orchestratorGuard({
		setLabel() {},
		on(name: string, handler: Handler) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		registerCommand() {},
		sendMessage(message: Fields, options: Fields) {
			log.push("send");
			sent.push({ message, options });
			resumed.resolve();
		},
		sendUserMessage() {},
	});
	const emit = async (name: string, event: Fields, ctx: Fields) => {
		const results: unknown[] = [];
		for (const handler of handlers.get(name) ?? []) results.push(await handler(event, ctx));
		return results;
	};
	return { emit, log, sent, resumed: resumed.promise };
}

function session(log: string[], id = "M1", extra: Fields = {}): Fields {
	return {
		agent: { kind: "main", id },
		model: { id: "claude-opus-5-5" },
		isIdle: () => true,
		abort: () => log.push("abort"),
		...extra,
	};
}

const retryStart = (delayMs: number): Fields => ({ attempt: 1, maxAttempts: 10, delayMs, errorMessage: "429 rate_limit_error" });
const stopped = (stopReason: string): Fields => ({ messages: [{ role: "user" }, { role: "assistant", stopReason }] });

describe("main-session usage-limit watch", () => {
	test("a 131 h wait arms a 5 min watch; a tick that finds the usage ok aborts the wait once, then resumes the turn once", async () => {
		writeOmp(usage(weekly(98)));
		const guard = loadGuard();
		const main = session(guard.log);
		await guard.emit("auto_retry_start", retryStart(HOURS_131), main);
		expect(live().map(timer => timer.ms)).toEqual([LIMIT_WATCH_MS]);
		expect(calls()).toEqual([]);
		await tick();
		expect(guard.log).toEqual(["abort", "send"]);
		expect(guard.sent[0]?.options).toEqual({ triggerTurn: true });
		expect(guard.sent[0]?.message).toEqual({ customType: "orchestrator-guard", content: LIMIT_OVER_NOTE, display: true });
		expect(LIMIT_OVER_NOTE).toMatch(/usage limit is over.*continue.*from where it stopped.*respawn.*429/i);
		expect(live()).toHaveLength(0);
		expect(calls()).toEqual(["usage invalidate -p anthropic", "usage --json -p anthropic"]);
	});

	test("a usage window that is still spent changes nothing, and each tick reads fresh: a report seen a moment ago does not hide the lift", async () => {
		writeOmp(usage(weekly(0)));
		const guard = loadGuard();
		await guard.emit("auto_retry_start", retryStart(HOURS_131), session(guard.log));
		expect(live()).toHaveLength(1);
		await tick();
		expect(guard.log).toEqual([]);
		expect(live()).toHaveLength(1);
		writeOmp(usage(weekly(98)));
		await tick();
		expect(guard.log).toEqual(["abort", "send"]);
	});

	test("the owner's input while the watch is armed checks the usage at once and passes through untouched; input with nothing armed reads nothing", async () => {
		writeOmp(usage(weekly(98)));
		const guard = loadGuard();
		const main = session(guard.log);
		const input = { text: "한도 풀어놨으니 계속", source: "interactive" };
		expect(await guard.emit("input", input, main)).toEqual([undefined]);
		await guard.emit("auto_retry_start", retryStart(HOURS_131), main);
		expect(live()).toHaveLength(1);
		expect(await guard.emit("input", input, main)).toEqual([undefined]);
		await guard.resumed;
		expect(guard.log).toEqual(["abort", "send"]);
		expect(calls()).toEqual(["usage invalidate -p anthropic", "usage --json -p anthropic"]);
		expect(live()).toHaveLength(0);
	});

	test("a second long wait within 2 min of a lift is left to omp's timer; after the window it is watched again", async () => {
		writeOmp(usage(weekly(98)));
		const guard = loadGuard();
		const main = session(guard.log);
		await guard.emit("auto_retry_start", retryStart(HOURS_131), main);
		await tick();
		expect(guard.log).toEqual(["abort", "send"]);
		await guard.emit("auto_retry_start", retryStart(HOURS_131), main);
		expect(live()).toHaveLength(0);
		Date.now = () => realNow() + TRY_WINDOW_MS + 1;
		await guard.emit("auto_retry_start", retryStart(HOURS_131), main);
		expect(live()).toHaveLength(1);
	});

	test("an agent_end whose last assistant message stopped disarms the watch; one that ended in an error does not", async () => {
		writeOmp(usage(weekly(98)));
		const guard = loadGuard();
		const main = session(guard.log);
		await guard.emit("auto_retry_start", retryStart(HOURS_131), main);
		expect(live()).toHaveLength(1);
		await guard.emit("agent_end", stopped("error"), main);
		expect(live()).toHaveLength(1);
		await guard.emit("agent_end", stopped("stop"), main);
		expect(live()).toHaveLength(0);
		await tick();
		expect(guard.log).toEqual([]);
	});

	test("the end of the retry (success, or the owner's Esc) and a new agent loop disarm the watch", async () => {
		writeOmp(usage(weekly(98)));
		const guard = loadGuard();
		const main = session(guard.log);
		const ends: [string, Fields][] = [
			["auto_retry_end", { success: true, attempt: 1 }],
			["auto_retry_end", { success: false, attempt: 1, finalError: "Retry cancelled" }],
			["agent_start", {}],
		];
		for (const [name, event] of ends) {
			await guard.emit("auto_retry_start", retryStart(HOURS_131), main);
			expect(live()).toHaveLength(1);
			await guard.emit(name, event, main);
			expect(live()).toHaveLength(0);
		}
		expect(guard.log).toEqual([]);
		expect(calls()).toEqual([]);
	});

	test("an unreadable usage report never lifts: failing command, not JSON, no report, no limits, a report that names a problem", async () => {
		const guard = loadGuard();
		await guard.emit("auto_retry_start", retryStart(HOURS_131), session(guard.log));
		expect(live()).toHaveLength(1);
		const unreadable = [undefined, "not json", JSON.stringify({ reports: [] }), usage(), JSON.stringify({ reports: [{ provider: "anthropic", problem: "failed", limits: [weekly(98)] }] })];
		for (const output of unreadable) {
			writeOmp(output);
			await tick();
			expect(guard.log).toEqual([]);
			expect(live()).toHaveLength(1);
		}
		expect(calls().filter(call => call.startsWith("usage --json"))).toHaveLength(unreadable.length);
		writeOmp(usage(weekly(98)));
		await tick();
		expect(guard.log).toEqual(["abort", "send"]);
	});

	for (const [name, ctx, lifts] of [
		["claude-opus-5-5 is not held by a spent Fable window", { model: { id: "claude-opus-5-5" } }, true],
		["a Fable model is held by it", { model: { id: "claude-fable-5-2" } }, false],
		["a session whose model is unknown is held by it", { model: undefined }, false],
	] as [string, Fields, boolean][]) {
		test(`model scope: ${name}`, async () => {
			writeOmp(usage(weekly(60), fable(0)));
			const guard = loadGuard();
			await guard.emit("auto_retry_start", retryStart(HOURS_131), session(guard.log, "M1", ctx));
			expect(live()).toHaveLength(1);
			await tick();
			expect(guard.log).toEqual(lifts ? ["abort", "send"] : []);
		});
	}

	test("only a main session's wait over 5 minutes is watched", async () => {
		const guard = loadGuard();
		await guard.emit("auto_retry_start", retryStart(8_000), session(guard.log));
		await guard.emit("auto_retry_start", retryStart(HOURS_131), { ...session(guard.log), agent: { kind: "sub", id: "W1" } });
		expect(live()).toHaveLength(0);
		await guard.emit("auto_retry_start", retryStart(HOURS_131), session(guard.log));
		expect(live()).toHaveLength(1);
	});

	test("the resume turn waits for the session to go idle after the abort", async () => {
		writeOmp(usage(weekly(98)));
		const guard = loadGuard();
		let polls = 0;
		const main = session(guard.log, "M1", {
			isIdle: () => ++polls > 3,
			abort: () => {
				guard.log.push("abort");
				instantTimeouts();
			},
		});
		await guard.emit("auto_retry_start", retryStart(HOURS_131), main);
		await tick();
		expect(guard.log).toEqual(["abort", "send"]);
		expect(polls).toBeGreaterThan(3);
	});

	test("a session that never goes idle after the abort gets no resume turn: its work is already running", async () => {
		writeOmp(usage(weekly(98)));
		const guard = loadGuard();
		const main = session(guard.log, "M1", {
			isIdle: () => false,
			abort: () => {
				guard.log.push("abort");
				instantTimeouts();
			},
		});
		await guard.emit("auto_retry_start", retryStart(HOURS_131), main);
		await tick();
		expect(guard.log).toEqual(["abort"]);
	});

	test("a failing abort ends the tick quietly without a resume turn", async () => {
		writeOmp(usage(weekly(98)));
		const guard = loadGuard();
		const main = session(guard.log, "M1", {
			abort: () => {
				throw new Error("abort failed");
			},
		});
		await guard.emit("auto_retry_start", retryStart(HOURS_131), main);
		expect(live()).toHaveLength(1);
		await tick();
		expect(guard.log).toEqual([]);
		expect(live()).toHaveLength(0);
	});

	test("two sessions are watched apart: one session's end leaves the other's watch armed", async () => {
		const guard = loadGuard();
		const first = session(guard.log, "M1");
		const second = session(guard.log, "M2");
		await guard.emit("auto_retry_start", retryStart(HOURS_131), first);
		await guard.emit("auto_retry_start", retryStart(HOURS_131), second);
		await guard.emit("auto_retry_start", retryStart(HOURS_131), second);
		expect(live()).toHaveLength(2);
		await guard.emit("agent_end", stopped("stop"), first);
		expect(live()).toHaveLength(1);
		await guard.emit("session_shutdown", {}, second);
		expect(live()).toHaveLength(0);
	});

	test("a session switch disarms the watch armed for the session that was left", async () => {
		const guard = loadGuard();
		await guard.emit("auto_retry_start", retryStart(HOURS_131), session(guard.log));
		expect(live()).toHaveLength(1);
		await guard.emit("session_switch", { reason: "new" }, session(guard.log, "M2"));
		expect(live()).toHaveLength(0);
	});

	test("a tick whose context has moved to another session disarms without lifting", async () => {
		writeOmp(usage(weekly(98)));
		const guard = loadGuard();
		let current = "S1";
		const main = session(guard.log, "M1", { sessionManager: { getSessionId: () => current } });
		await guard.emit("auto_retry_start", retryStart(HOURS_131), main);
		expect(live()).toHaveLength(1);
		current = "S2";
		await tick();
		expect(guard.log).toEqual([]);
		expect(live()).toHaveLength(0);
	});
});
