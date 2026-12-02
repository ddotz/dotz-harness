import { describe, expect, test } from "bun:test";
import loopMode, { type AgentEnd, type Api, type Ctx, type LoopRequest, type SetResult, type ToolParams, applyQueued, toRequest } from "../../extensions/loop-mode.ts";

type Request = LoopRequest;
type Outcome = SetResult;
const busy: Outcome = { ok: false, code: "busy", message: "The session is busy with a turn or compaction; retry once it is idle.", state: { loop: { status: "inactive" } } };

function fakeCtx(outcomes: Outcome[], kind = "main") {
	const calls: Request[] = [];
	let status: "inactive" | "active" = "inactive";
	const ctx: Ctx = {
		agent: { kind },
		sessionModes: {
			getState: () => ({ loop: { status } }),
			set: async request => {
				calls.push(request);
				const outcome = outcomes.shift() ?? { ok: true, changed: true };
				if (outcome.ok) status = request.action === "enter" ? "active" : "inactive";
				return outcome;
			},
		},
	};
	return { ctx, calls };
}

function harness(ctx: Ctx) {
	const sent: string[] = [];
	const handlers = new Map<string, (event: AgentEnd, ctx: Ctx) => Promise<void> | void>();
	let execute: ((params: ToolParams) => Promise<{ isError?: boolean; content: { text: string }[] }>) | undefined;
	const node = { optional: () => node };
	loopMode({
		zod: { object: () => node, enum: () => node, string: () => node, number: () => node, boolean: () => node },
		on: (event: string, handler: (event: AgentEnd, ctx: Ctx) => Promise<void> | void) => {
			handlers.set(event, handler);
		},
		sendUserMessage: text => void sent.push(text),
		registerTool: tool => {
			execute = params => tool.execute("id", params, undefined, undefined, ctx);
		},
	} as Api);
	const onEnd = handlers.get("agent_end");
	const onSwitch = handlers.get("session_switch");
	if (!onEnd || !onSwitch || !execute) throw new Error("loop-mode did not register its handlers and tool");
	const assistant = (stopReason: string) => ({ role: "assistant", stopReason, content: [] });
	return {
		sent,
		execute,
		endTurn: () => onEnd({ messages: [assistant("stop")] }, ctx),
		continueRun: () => onEnd({ willContinue: true, messages: [assistant("stop")] }, ctx),
		abortTurn: () => onEnd({ messages: [assistant("aborted")] }, ctx),
		switchSession: () => onSwitch({}, ctx),
	};
}

const refused = (r: unknown) => typeof r === "object" && r !== null && "isError" in r && r.isError === true;

describe("loop tool", () => {
	test("enter is queued during the turn and applied with omp's request shape after it ends, then the prompt starts the loop", async () => {
		const { ctx, calls } = fakeCtx([]);
		const { sent, execute, endTurn } = harness(ctx);
		const result = await execute({ action: "enter", prompt: "next step", condition: { command: "test -f done" }, iterations: 5 });
		expect(result.isError).toBe(false);
		expect(calls).toEqual([]);
		await endTurn();
		expect(calls).toEqual([{ mode: "loop", action: "enter", prompt: "next step", condition: { command: "test -f done", until: true }, limit: { kind: "iterations", iterations: 4 } }]);
		expect(sent).toEqual(["next step"]);
	});

	test("an agent_end while the run continues keeps the request until the run is over", async () => {
		const { ctx, calls } = fakeCtx([]);
		const { sent, execute, continueRun, endTurn } = harness(ctx);
		await execute({ action: "enter", prompt: "go", condition: { command: "true" } });
		await continueRun();
		expect(calls).toEqual([]);
		await endTurn();
		expect(calls.length).toBe(1);
		expect(sent).toEqual(["go"]);
	});

	test("an aborted turn or a session switch drops the request, and a later run applies nothing", async () => {
		for (const cancel of ["abortTurn", "switchSession"] as const) {
			const { ctx, calls } = fakeCtx([]);
			const h = harness(ctx);
			await h.execute({ action: "enter", prompt: "go", condition: { command: "true" } });
			await h[cancel]();
			await h.endTurn();
			expect(calls).toEqual([]);
			expect(h.sent).toEqual([]);
		}
	});

	test("minutes become a duration limit and until:false is kept", () => {
		const { ctx } = fakeCtx([]);
		expect(toRequest({ action: "enter", prompt: "p", condition: { command: "pgrep x", until: false }, minutes: 1.5 }, ctx)).toEqual({ mode: "loop", action: "enter", prompt: "p", condition: { command: "pgrep x", until: false }, limit: { kind: "duration", durationMs: 90_000 } });
	});

	test("a busy refusal is retried until omp accepts", async () => {
		const { ctx, calls } = fakeCtx([busy, busy]);
		const outcome = await applyQueued({ mode: "loop", action: "exit" }, ctx, async () => {});
		expect(outcome.ok).toBe(true);
		expect(calls.length).toBe(3);
	});

	test("a non-busy refusal wakes the session with omp's message and the fallback, without the prompt", async () => {
		const conflict: Outcome = { ok: false, code: "invalid_request", message: "Loop mode is already active; exit it before changing its bounds.", state: { loop: { status: "active" } } };
		const { ctx } = fakeCtx([conflict]);
		const { sent, execute, endTurn } = harness(ctx);
		await execute({ action: "enter", prompt: "go", condition: { command: "true" } });
		await endTurn();
		expect(sent.length).toBe(1);
		expect(sent[0]).toContain("invalid_request");
		expect(sent[0]).toContain("already active");
		expect(sent[0]).toContain("timeout: 0");
	});

	test("a turn without a queued request changes nothing", async () => {
		const { ctx, calls } = fakeCtx([]);
		const { sent, endTurn } = harness(ctx);
		await endTurn();
		expect(calls).toEqual([]);
		expect(sent).toEqual([]);
	});

	test("refusals: subagent, no mode control, missing condition or prompt, both bounds, bad bounds", () => {
		const main = fakeCtx([]).ctx;
		expect(refused(toRequest({ action: "enter", prompt: "p", condition: { command: "true" } }, fakeCtx([], "sub").ctx))).toBe(true);
		expect(refused(toRequest({ action: "exit" }, { agent: { kind: "main" } }))).toBe(true);
		for (const params of [
			{ action: "enter", prompt: "p" },
			{ action: "enter", prompt: "p", condition: { command: "  " } },
			{ action: "enter", prompt: "p", condition: {} },
			{ action: "enter", condition: { command: "true" } },
			{ action: "enter", prompt: "p", condition: { command: "true" }, iterations: 2, minutes: 1 },
			{ action: "enter", prompt: "p", condition: { command: "true" }, iterations: 0 },
			{ action: "enter", prompt: "p", condition: { command: "true" }, iterations: 1 },
			{ action: "enter", prompt: "p", condition: { command: "true" }, iterations: 1.5 },
			{ action: "enter", prompt: "p", condition: { command: "true" }, minutes: -1 },
		] as ToolParams[]) {
			expect(refused(toRequest(params, main))).toBe(true);
		}
	});

	test("exit needs no condition", () => {
		expect(toRequest({ action: "exit" }, fakeCtx([]).ctx)).toEqual({ mode: "loop", action: "exit" });
	});
});
