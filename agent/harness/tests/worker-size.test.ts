import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import orchestratorGuard, { clearUsageCache } from "../../extensions/orchestrator-guard.ts";
import { type FinishedWorker, loadState, type ProjectState, saveState, type WorkerState } from "../guard/state.ts";
import { familyOf, measureFinishedWorkers, sizeNote } from "../guard/worker-size.ts";

type Fields = Record<string, unknown>;
type Handler = (event: Fields, ctx: Fields) => unknown;
interface Verdict {
	block?: boolean;
	reason?: string;
	additionalContext?: string;
}

const ENV_KEYS = ["ORCH_GUARD_STATE_DIR", "ORCH_GUARD_LOG_DIR", "ORCH_GUARD_WORKER_ENV", "ORCH_GUARD_AGENT_DIR", "DOTZ_LANE", "PATH"] as const;

let saved: Record<string, string | undefined> = {};
let sandbox = "";
let cwd = "";
let sessionFile = "";
let artifacts = "";

beforeEach(() => {
	saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	sandbox = mkdtempSync(join(tmpdir(), "og-size-"));
	cwd = join(sandbox, "proj");
	mkdirSync(cwd);
	sessionFile = join(sandbox, "sessions", "main.jsonl");
	artifacts = join(sandbox, "sessions", "main");
	mkdirSync(artifacts, { recursive: true });
	process.env.ORCH_GUARD_STATE_DIR = join(sandbox, "state");
	process.env.ORCH_GUARD_LOG_DIR = join(sandbox, "logs");
	process.env.ORCH_GUARD_WORKER_ENV = join(sandbox, "worker-env.sh");
	process.env.ORCH_GUARD_AGENT_DIR = join(sandbox, "agent");
	delete process.env.DOTZ_LANE;
	writeFileSync(join(sandbox, "worker-env.sh"), "ORCH_GUARD_WORKER_ENV_ACTIVE=1\nexport ORCH_GUARD_WORKER_ENV_ACTIVE\n");
	const bin = join(sandbox, "bin");
	mkdirSync(bin, { recursive: true });
	const usage = { reports: [{ provider: "anthropic", limits: [{ id: "anthropic:5h", amount: { remaining: 80 } }, { id: "anthropic:7d", amount: { remaining: 60 } }, { id: "anthropic:7d:fable", amount: { remaining: 80 } }] }] };
	writeFileSync(join(bin, "omp"), `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify(usage)}\nJSON\n`, { mode: 0o755 });
	process.env.PATH = `${bin}:${saved.PATH ?? ""}`;
	clearUsageCache();
});

afterEach(() => {
	clearUsageCache();
	for (const key of ENV_KEYS) {
		const value = saved[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(sandbox, { recursive: true, force: true });
});

const assistant = (input: number, cacheRead: number, cacheWrite: number): string => JSON.stringify({ type: "message", message: { role: "assistant", usage: { input, cacheRead, cacheWrite } } });
const compaction = JSON.stringify({ type: "compaction", tokensBefore: 300000 });

function workerSession(id: string, lines: string[]): void {
	writeFileSync(join(artifacts, `${id}.jsonl`), `${lines.join("\n")}\n`);
	writeFileSync(join(artifacts, `${id}.md`), "done\n");
}

const worker = (extra: Partial<WorkerState> = {}): WorkerState => ({ brief: "do a thing", spawnedAt: Date.now(), status: "completed", ...extra });
const stateOf = (workers: Record<string, WorkerState>): ProjectState => ({ cwd, workers });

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
	return async (name: string, event: Fields, ctx: Fields): Promise<Verdict | undefined> => {
		let result: unknown;
		for (const handler of handlers.get(name) ?? []) result = (await handler(event, ctx)) ?? result;
		return result as Verdict | undefined;
	};
}

const main: Fields = { agent: { kind: "main", id: "S1" }, get cwd() { return cwd; }, sessionManager: { getSessionId: () => "S1", getSessionFile: () => sessionFile }, hasUI: false, ui: { notify() {} } };
let seq = 0;
const changeBrief = (items: number): string => `# Change\n${Array.from({ length: items }, (_, i) => `- item ${i + 1}`).join("\n")}\n\nAcceptance: bun test passes`;
const spawn = (name: string, items: number): Fields => ({ toolName: "task", toolCallId: `c${++seq}`, input: { context: "ctx", tasks: [{ name, task: changeBrief(items) }] } });
const finished = (id: string, extra: Partial<FinishedWorker> = {}): FinishedWorker => ({ id, items: 3, peak: 100_000, compacted: false, at: Date.now(), ...extra });

describe("familyOf", () => {
	test("strips trailing digits and a trailing Fix, Retry or Rework", () => {
		for (const name of ["PeerBus", "PeerBus2", "PeerBusFix", "PeerBusFix2", "PeerBusRetry", "PeerBusRework3"]) expect(familyOf(name)).toBe("PeerBus");
		expect(familyOf("Fix")).toBe("Fix");
		expect(familyOf("PeerBusTests")).toBe("PeerBusTests");
	});
});

describe("measuring a finished worker", () => {
	test("peak context is the largest input + cacheRead + cacheWrite; a compaction entry sets compacted", () => {
		workerSession("Big", [assistant(4, 100_000, 20_000), assistant(2, 250_000, 40_000), compaction, assistant(2, 90_000, 5_000)]);
		workerSession("Small", [assistant(4, 10_000, 5_000), assistant(2, 30_000, 6_000)]);
		const state = stateOf({ Big: worker(), Small: worker() });
		expect(measureFinishedWorkers(sessionFile, state)).toBe(true);
		expect(state.workers.Big).toMatchObject({ peak: 290_002, compacted: true });
		expect(state.workers.Small).toMatchObject({ peak: 36_002, compacted: false });
	});

	test("a running worker, a worker without a session file and an empty file stay unmeasured", () => {
		workerSession("Running", [assistant(1, 1, 1)]);
		workerSession("Empty", []);
		const state = stateOf({ Running: worker({ status: "running" }), Gone: worker(), Empty: worker() });
		measureFinishedWorkers(sessionFile, state);
		for (const id of ["Running", "Gone", "Empty"]) {
			expect(state.workers[id].peak).toBeUndefined();
			expect(state.workers[id].compacted).toBeUndefined();
		}
	});

	test("the measurement outlives the worker record: saveState drops the finished worker and keeps its size", () => {
		workerSession("Done", [assistant(2, 200_000, 50_000), compaction]);
		const state = stateOf({ Done: worker({ items: 4 }) });
		measureFinishedWorkers(sessionFile, state);
		saveState(state);
		const reloaded = loadState(cwd);
		expect(reloaded.workers.Done).toBeUndefined();
		expect(reloaded.finished).toMatchObject([{ id: "Done", items: 4, peak: 250_002, compacted: true }]);
	});

	test("a tool result that settles a worker records its size", async () => {
		workerSession("Fresh", [assistant(2, 200_000, 50_000), compaction]);
		saveState(stateOf({ Fresh: worker({ status: "running", items: 5 }) }));
		const emit = loadGuard();
		await emit("tool_result", { toolName: "wait", toolCallId: "w1", input: {}, content: [{ type: "text", text: '<task-result id="Fresh" status="completed">ok</task-result>' }] }, main);
		expect(loadState(cwd).finished).toMatchObject([{ id: "Fresh", items: 5, peak: 250_002, compacted: true }]);
	});

	test("a spawn result records the change-item count of the brief", async () => {
		const emit = loadGuard();
		await emit("tool_result", { toolName: "task", toolCallId: "t1", input: { tasks: [{ name: "Spawned", task: changeBrief(4) }] }, details: { progress: [{ id: "Spawned" }] }, content: [{ type: "text", text: "Spawned agent `Spawned`" }] }, main);
		expect(loadState(cwd).workers.Spawned.items).toBe(4);
	});
});

describe("the rate line", () => {
	test("N of the last M workers compacted, with the largest peak, only when N > 0", () => {
		const some = { cwd, workers: {}, finished: [finished("A", { compacted: true, peak: 310_000 }), finished("B"), finished("C", { compacted: true, peak: 305_000 })] };
		expect(sizeNote(some)).toBe("2 of your last 3 workers compacted (peak 310K)");
		expect(sizeNote({ cwd, workers: {}, finished: [finished("A"), finished("B")] })).toBeUndefined();
		expect(sizeNote({ cwd, workers: {} })).toBeUndefined();
	});

	test("counts only the last 10 finished workers", () => {
		const finishedList = [finished("Old", { compacted: true, peak: 400_000 }), ...Array.from({ length: 10 }, (_, i) => finished(`W${i}`))];
		expect(sizeNote({ cwd, workers: {}, finished: finishedList })).toBeUndefined();
	});

	test("a spawn adds the line to the guard's feedback", async () => {
		saveState({ cwd, workers: {}, finished: [finished("A", { compacted: true, peak: 310_000 }), finished("B")] });
		const verdict = await loadGuard()("tool_call", spawn("Fresh", 2), main);
		expect(verdict?.block).toBeUndefined();
		expect(verdict?.additionalContext).toContain("1 of your last 2 workers compacted (peak 310K)");
	});
});

describe("the family rule", () => {
	const compactedPredecessor = (id = "PeerBus") => saveState({ cwd, workers: {}, finished: [finished(id, { items: 4, peak: 305_000, compacted: true })] });

	test("a same-size brief after a compacted family member is refused, naming the worker, its items and its peak", async () => {
		compactedPredecessor();
		const verdict = await loadGuard()("tool_call", spawn("PeerBus2", 4), main);
		expect(verdict?.block).toBe(true);
		expect(verdict?.reason).toContain("PeerBus");
		expect(verdict?.reason).toContain("4 change items");
		expect(verdict?.reason).toContain("305K");
		expect(verdict?.reason).toContain("split");
	});

	test("a Fix name is the same family", async () => {
		compactedPredecessor();
		expect((await loadGuard()("tool_call", spawn("PeerBusFix", 5), main))?.block).toBe(true);
	});

	test("a narrower brief is allowed", async () => {
		compactedPredecessor();
		expect((await loadGuard()("tool_call", spawn("PeerBus2", 3), main))?.block).toBeUndefined();
	});

	test("another family is allowed", async () => {
		compactedPredecessor();
		expect((await loadGuard()("tool_call", spawn("AsyncChecks", 4), main))?.block).toBeUndefined();
	});

	test("a family member that did not compact, or has no data, does not refuse", async () => {
		saveState({ cwd, workers: {}, finished: [finished("PeerBus", { items: 4, compacted: false })] });
		expect((await loadGuard()("tool_call", spawn("PeerBus2", 4), main))?.block).toBeUndefined();
		saveState({ cwd, workers: { PeerBusB: worker({ items: 4 }) } });
		expect((await loadGuard()("tool_call", spawn("PeerBusB2", 4), main))?.block).toBeUndefined();
	});

	test("a compacted predecessor whose brief size was not recorded does not refuse", async () => {
		saveState({ cwd, workers: {}, finished: [{ id: "PeerBus", peak: 305_000, compacted: true, at: Date.now() }] });
		expect((await loadGuard()("tool_call", spawn("PeerBus2", 4), main))?.block).toBeUndefined();
	});

	test("a compacted predecessor whose brief counted no change items does not refuse: the count says nothing a narrower brief could beat", async () => {
		saveState({ cwd, workers: {}, finished: [finished("PeerBus", { items: 0, peak: 305_000, compacted: true })] });
		expect((await loadGuard()("tool_call", spawn("PeerBus2", 0), main))?.block).toBeUndefined();
	});

	test("with two compacted family members the brief must be narrower than the narrowest", async () => {
		saveState({ cwd, workers: {}, finished: [finished("PeerBus", { items: 4, compacted: true }), finished("PeerBus2", { items: 2, compacted: true })] });
		expect((await loadGuard()("tool_call", spawn("PeerBus3", 3), main))?.block).toBe(true);
		expect((await loadGuard()("tool_call", spawn("PeerBus3", 1), main))?.block).toBeUndefined();
	});
});
