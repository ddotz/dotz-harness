import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { orchestratorState } from "../../extensions/harness-tools.ts";
import { loadState, type ProjectState, pruneStateDir, saveState, settleFromText, stateDir, stateSummary, WORKER_MAX_RUNTIME_MS, type WorkerState } from "../guard/state.ts";

const HOUR = 3600_000;
const DAY = 24 * HOUR;

let base = "";
let live = "";
let saved: string | undefined;

function writeState(name: string, cwd: string, workers: Record<string, WorkerState>): string {
	const path = join(stateDir(), `${name}.json`);
	writeFileSync(path, `${JSON.stringify({ cwd, workers }, null, 2)}\n`);
	return path;
}

function keepPatch(group: string, id: string, ageMs: number): string {
	const dir = join(stateDir(), "patches", group);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, `${id}.patch`);
	writeFileSync(path, "diff --git a/x b/x\n");
	const at = new Date(Date.now() - ageMs);
	utimesSync(path, at, at);
	return path;
}

const worker = (extra: Partial<WorkerState> = {}): WorkerState => ({ brief: "do a thing", spawnedAt: Date.now() - 2 * DAY, status: "completed", ...extra });

const workersOf = (path: string): Record<string, WorkerState> => JSON.parse(readFileSync(path, "utf8")).workers;

beforeEach(() => {
	saved = process.env.ORCH_GUARD_STATE_DIR;
	base = mkdtempSync(join(tmpdir(), "state-prune-"));
	process.env.ORCH_GUARD_STATE_DIR = join(base, "orchestrator-state");
	live = join(base, "project");
	mkdirSync(live);
	mkdirSync(stateDir(), { recursive: true });
});

afterEach(() => {
	if (saved === undefined) delete process.env.ORCH_GUARD_STATE_DIR;
	else process.env.ORCH_GUARD_STATE_DIR = saved;
	rmSync(base, { recursive: true, force: true });
});

describe("pruneStateDir", () => {
	test("a running record whose state file nobody touched for a day is a worker that is gone: marked lost and dropped; a quiet file with a recent worker, and a recently written file, are left running", () => {
		const day = 24 * HOUR;
		const quiet = (path: string) => utimesSync(path, new Date(Date.now() - 2 * day), new Date(Date.now() - 2 * day));
		const gone = writeState("gone", live, { w: worker({ status: "running", spawnedAt: Date.now() - 3 * day }) });
		quiet(gone);
		const young = writeState("young", live, { w: worker({ status: "running", spawnedAt: Date.now() - HOUR }) });
		quiet(young);
		const active = writeState("active", live, { w: worker({ status: "running", spawnedAt: Date.now() - 3 * day }) });
		const report = pruneStateDir();
		expect(report.lostWorkers).toBe(1);
		expect(workersOf(gone)).toEqual({});
		expect(workersOf(young).w?.status).toBe("running");
		expect(workersOf(active).w?.status).toBe("running");
	});

	test("a dotz lane worker (no runtime limit) that runs 3 hours survives saveState and a prune of a state file written an hour ago", () => {
		const saved = process.env.DOTZ_LANE;
		process.env.DOTZ_LANE = "worker-code-gate";
		try {
			const state = loadState(live);
			state.workers.long = worker({ status: "running", spawnedAt: Date.now() - 3 * HOUR });
			saveState(state);
			expect(loadState(live).workers.long?.status).toBe("running");
			const path = join(stateDir(), readdirSync(stateDir()).find(name => name.endsWith(".json")) as string);
			utimesSync(path, new Date(Date.now() - HOUR), new Date(Date.now() - HOUR));
			expect(pruneStateDir().lostWorkers).toBe(0);
			expect(loadState(live).workers.long?.status).toBe("running");
		} finally {
			if (saved === undefined) delete process.env.DOTZ_LANE;
			else process.env.DOTZ_LANE = saved;
		}
	});

	test("the state file of a folder on a volume that is not mounted stays, with its unapplied kept patch; a folder gone from a parent that exists is deleted", () => {
		const patch = keepPatch("g1", "unmounted", 9 * DAY);
		const unmounted = writeState("unmounted", "/Volumes/ExternalSSD-not-mounted/project", { w: worker({ patch }) });
		const removed = writeState("removed", join(base, "removed-lane"), {});
		const report = pruneStateDir();
		expect(existsSync(unmounted)).toBe(true);
		expect(existsSync(patch)).toBe(true);
		expect(existsSync(removed)).toBe(false);
		expect(report.deletedFiles).toBe(1);
	});

	test("a state file of a deleted folder that still references an unapplied kept patch whose file exists is not deleted", () => {
		const patch = keepPatch("g1", "waiting", 9 * DAY);
		const path = writeState("gone", join(base, "removed-lane"), { w: worker({ patch }) });
		pruneStateDir();
		expect(existsSync(path)).toBe(true);
		expect(existsSync(patch)).toBe(true);
	});

	test("the state file of a folder whose parent is gone too (a removed dotz lane worktree, a deleted mkdtemp folder) is deleted, not kept forever", () => {
		const path = writeState("lane", join(base, "lanes", "worker-x", "worktree"), { w: worker({ status: "running", spawnedAt: Date.now() }) });
		expect(pruneStateDir().deletedFiles).toBe(1);
		expect(existsSync(path)).toBe(false);
	});

	test("the state file of a project at the root of a volume that is not mounted stays", () => {
		const path = writeState("root", "/Volumes/ExternalSSD-not-mounted", {});
		expect(pruneStateDir().deletedFiles).toBe(0);
		expect(existsSync(path)).toBe(true);
	});

	test("a settled worker whose patch was applied or discarded goes; one whose kept patch is still waiting stays until it is a week old", () => {
		const waiting = keepPatch("g1", "waiting", DAY);
		const applied = keepPatch("g1", "applied", DAY);
		const path = writeState("a", live, {
			applied: worker({ patch: applied, applied: true }),
			discarded: worker({ patch: join(stateDir(), "patches", "g1", "discarded.patch") }),
			waiting: worker({ patch: waiting }),
			ancient: worker({ patch: waiting, spawnedAt: Date.now() - 8 * DAY }),
		});
		const report = pruneStateDir();
		expect(Object.keys(workersOf(path))).toEqual(["waiting"]);
		expect(report.droppedWorkers).toBe(3);
	});

	test("a kept patch no state references and older than a week is deleted with its empty folder; a referenced or recent one stays", () => {
		const referenced = keepPatch("g1", "referenced", 9 * DAY);
		const recent = keepPatch("g1", "recent", 2 * DAY);
		const stale = keepPatch("g1", "stale", 9 * DAY);
		const lonely = keepPatch("g2", "lonely", 9 * DAY);
		writeState("a", live, { referenced: worker({ patch: referenced }) });
		const report = pruneStateDir();
		expect(existsSync(stale)).toBe(false);
		expect(existsSync(lonely)).toBe(false);
		expect(existsSync(join(stateDir(), "patches", "g2"))).toBe(false);
		expect(existsSync(referenced)).toBe(true);
		expect(existsSync(recent)).toBe(true);
		expect(report.deletedPatches).toBe(2);
		expect(report.keptPatches).toBe(4);
	});

	test("the patches of a deleted state file are unreferenced and go once they are a week old", () => {
		const orphaned = keepPatch("g1", "orphaned", 9 * DAY);
		writeState("gone", join(base, "removed"), { orphaned: worker({ patch: orphaned, applied: true }) });
		pruneStateDir();
		expect(existsSync(orphaned)).toBe(false);
	});

	test("a dry run reports the same counts as the real run and changes nothing", () => {
		const gone = writeState("gone", join(base, "removed"), {});
		const path = writeState("a", live, { old: worker({ status: "running", spawnedAt: Date.now() - 3 * DAY }), done: worker({ applied: true, patch: keepPatch("g1", "done", DAY) }) });
		utimesSync(path, new Date(Date.now() - 2 * DAY), new Date(Date.now() - 2 * DAY));
		const stale = keepPatch("g1", "stale", 9 * DAY);
		const before = readdirSync(stateDir(), { recursive: true }).sort();
		const planned = pruneStateDir({ dry: true });
		expect(readdirSync(stateDir(), { recursive: true }).sort()).toEqual(before);
		expect(readFileSync(path, "utf8")).toContain('"running"');
		expect(planned).toEqual({ stateFiles: 2, deletedFiles: 1, lostWorkers: 1, droppedWorkers: 2, keptPatches: 2, deletedPatches: 1 });
		expect(pruneStateDir()).toEqual(planned);
		expect(existsSync(gone) || existsSync(stale)).toBe(false);
	});

	test("a state file that does not parse is left alone and keeps every old patch, which it may reference", () => {
		const path = join(stateDir(), "half-written.json");
		writeFileSync(path, '{"cwd": "/nowhere", "workers": {');
		const maybeReferenced = keepPatch("g1", "maybe", 9 * DAY);
		const report = pruneStateDir();
		expect(existsSync(path)).toBe(true);
		expect(existsSync(maybeReferenced)).toBe(true);
		expect(report.deletedFiles).toBe(0);
	});

	test("a state file with nothing to prune is not rewritten", () => {
		const path = writeState("a", live, { w: worker({ status: "running", spawnedAt: Date.now() }) });
		const at = new Date(Date.now() - 3 * DAY);
		utimesSync(path, at, at);
		pruneStateDir();
		expect(Date.now() - Bun.file(path).lastModified).toBeGreaterThan(2 * DAY);
	});
});

describe("two sessions in one folder", () => {
	test("each save keeps the workers the other session wrote, and a dropped worker stays dropped", () => {
		const first = loadState(live);
		const second = loadState(live);
		first.workers.a = worker({ status: "running", spawnedAt: Date.now() });
		saveState(first);
		second.workers.b = worker({ status: "running", spawnedAt: Date.now() });
		saveState(second);
		expect(Object.keys(loadState(live).workers).sort()).toEqual(["a", "b"]);
		first.workers.a.status = "completed";
		saveState(first);
		expect(Object.keys(loadState(live).workers)).toEqual(["b"]);
		saveState(first);
		expect(Object.keys(loadState(live).workers)).toEqual(["b"]);
	});

	test("a save leaves no temp file in the state dir", () => {
		const state = loadState(live);
		state.workers.a = worker({ status: "running", spawnedAt: Date.now() });
		saveState(state);
		expect(readdirSync(stateDir()).filter(name => !name.endsWith(".json"))).toEqual([]);
	});

	test("two sessions keeping a patch of the same worker id get two files; one session keeping it again gets its own", () => {
		const captured = join(base, "captured.patch");
		writeFileSync(captured, "diff --git a/x b/x\n");
		const text = `<task-result id="Same" status="completed">changes captured at \`${captured}\`</task-result>`;
		const kept = (session: string) => {
			const state: ProjectState = { cwd: live, workers: {} };
			settleFromText(state, text, session);
			return state.workers.Same.patch;
		};
		const one = kept("session-1");
		const two = kept("session-2");
		expect(one).not.toBe(two);
		expect(existsSync(one ?? "") && existsSync(two ?? "")).toBe(true);
		expect(kept("session-1")).toBe(one);
	});

	test("the doctor and the state summary list the workers of their own session and the records that carry no session", () => {
		const state = loadState(live);
		state.workers.mine = worker({ status: "running", spawnedAt: Date.now(), session: "A" });
		state.workers.theirs = worker({ status: "running", spawnedAt: Date.now(), session: "B" });
		state.workers.legacy = worker({ status: "running", spawnedAt: Date.now() });
		saveState(state);
		const listed = orchestratorState(live, "A").map(line => line.split(":")[0]);
		expect(listed.sort()).toEqual(["legacy", "mine"]);
		expect(stateSummary(loadState(live), false, "A")).not.toContain("theirs");
		expect(stateSummary(loadState(live), false, "B")).toContain("theirs");
		expect(stateSummary(loadState(live), false, "B")).not.toContain("mine");
		expect(orchestratorState(live, undefined)).toHaveLength(3);
		expect(Object.keys(loadState(live).workers).sort()).toEqual(["legacy", "mine", "theirs"]);
	});

	test("a session's stale copy of another session's worker never undoes the owner's update or revives a worker the owner dropped", () => {
		const owner = loadState(live);
		owner.workers.x = worker({ status: "running", spawnedAt: Date.now(), session: "A" });
		owner.workers.y = worker({ status: "running", spawnedAt: Date.now(), session: "A" });
		saveState(owner, "A");
		const other = loadState(live);
		owner.workers.x.peak = 123_000;
		owner.workers.y.status = "completed";
		saveState(owner, "A");
		other.workers.z = worker({ status: "running", spawnedAt: Date.now(), session: "B" });
		saveState(other, "B");
		const saved = loadState(live).workers;
		expect(saved.x.peak).toBe(123_000);
		expect(saved.y).toBeUndefined();
		expect(saved.z.session).toBe("B");
	});
});

test("the worker max runtime the prune uses is the task.maxRuntimeMs of config.yml", () => {
	const config = readFileSync(join(import.meta.dir, "../../config.yml"), "utf8");
	expect(Number(config.match(/^ {2}maxRuntimeMs: (\d+)$/m)?.[1])).toBe(WORKER_MAX_RUNTIME_MS);
});
