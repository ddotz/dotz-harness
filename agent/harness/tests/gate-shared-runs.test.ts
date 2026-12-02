import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimFile, claimRun, peerClaim, releaseClaim, settleClaim, awaitPeer } from "../gate/shared-runs.ts";
import { readPassed } from "../gate/log.ts";
import type { Claim } from "../gate/shared-runs.ts";
import { appears, commitGate, countCommand, edit, eventually, fixture, outcomes, releaseCheck, runs, session, useGateFixtures, waitForFile } from "./done-gate-fixture";
import type { Fixture, Session } from "./done-gate-fixture";

useGateFixtures();

const CHECK = { name: "slow", command: "run-slow", paths: ["src/**"], timeoutSec: 60 };
const PASS = { code: 0, signal: null, timedOut: false, output: "" };

let state = "";
const saved = process.env.DONE_GATE_STATE_DIR;
const children: ChildProcess[] = [];

beforeEach(() => {
	state = mkdtempSync(join(tmpdir(), "shared-runs-"));
	process.env.DONE_GATE_STATE_DIR = state;
});

afterEach(() => {
	for (const child of children.splice(0)) child.kill("SIGKILL");
	rmSync(state, { recursive: true, force: true });
	if (saved === undefined) delete process.env.DONE_GATE_STATE_DIR;
	else process.env.DONE_GATE_STATE_DIR = saved;
});

const claim = (owner: string, over: Partial<Claim> = {}): Claim => ({ owner, pid: process.pid, startedAt: Date.now(), print: "P", command: CHECK.command, timeoutSec: CHECK.timeoutSec, ...over });

function deadPid(): number {
	const pid = spawnSync(process.execPath, ["-e", ""]).pid;
	if (pid === undefined) throw new Error("no pid for the exited child");
	return pid;
}

function otherProcess(body: string): ChildProcess {
	const shared = JSON.stringify(join(import.meta.dir, "..", "gate", "shared-runs.ts"));
	const child = spawn(process.execPath, ["-e", `import { claimRun, settleClaim } from ${shared}; const repo = "/repo"; const base = { owner: "other", pid: process.pid, startedAt: Date.now(), print: "P", command: "run-slow", timeoutSec: 60 }; ${body}`], { env: process.env, stdio: "ignore" });
	children.push(child);
	return child;
}

describe("shared runs: one run of a check per repo, check and tree fingerprint across processes", () => {
	test("a live claim of another owner on the same fingerprint and command is seen; the caller's own, another fingerprint, another command and a stale one are not", () => {
		claimRun("/repo", "slow", claim("other"));
		expect(peerClaim("/repo", CHECK, "P", "me")?.owner).toBe("other");
		expect(peerClaim("/repo", CHECK, "P", "other")).toBeUndefined();
		expect(peerClaim("/repo", CHECK, "Q", "me")).toBeUndefined();
		expect(peerClaim("/repo", { ...CHECK, command: "run-fast" }, "P", "me")).toBeUndefined();
		expect(peerClaim("/repo", CHECK, "P", "me", Date.now() + (CHECK.timeoutSec + 60) * 1000)).toBeUndefined();
	});

	test("a claim whose process is gone never blocks, and is removed", () => {
		claimRun("/repo", "slow", claim("other", { pid: deadPid() }));
		expect(peerClaim("/repo", CHECK, "P", "me")).toBeUndefined();
		expect(existsSync(claimFile("/repo", "slow"))).toBe(false);
	});

	test("only the claim's owner releases it", () => {
		claimRun("/repo", "slow", claim("other"));
		releaseClaim("/repo", "slow", "me");
		expect(existsSync(claimFile("/repo", "slow"))).toBe(true);
		releaseClaim("/repo", "slow", "other");
		expect(existsSync(claimFile("/repo", "slow"))).toBe(false);
	});

	test("a waiter in this process gets the pass that another process records while it waits, and does not start a run", async () => {
		const child = otherProcess(`claimRun(repo, "slow", base); await Bun.sleep(400); settleClaim(repo, "slow", "other", "P", { code: 0, signal: null, timedOut: false, output: "" }); await Bun.sleep(5000);`);
		await eventually(() => existsSync(claimFile("/repo", "slow")));
		const started = Date.now();
		const peer = await awaitPeer("/repo", CHECK, "P", "me", { until: Date.now() + 5000 });
		expect(peer.kind).toBe("result");
		expect(Date.now() - started).toBeGreaterThanOrEqual(200);
		if (peer.kind === "result") expect(peer.result.code).toBe(0);
		child.kill("SIGKILL");
	}, 15_000);

	test("a waiter gives up on an owner killed mid-run as soon as its pid is gone", async () => {
		const child = otherProcess(`claimRun(repo, "slow", base); await Bun.sleep(60000);`);
		await eventually(() => existsSync(claimFile("/repo", "slow")));
		setTimeout(() => child.kill("SIGKILL"), 300);
		const peer = await awaitPeer("/repo", CHECK, "P", "me", { until: Date.now() + 10_000 });
		expect(peer.kind).toBe("none");
	}, 15_000);

	test("a waiter still waiting at its deadline reports the run as running", async () => {
		claimRun("/repo", "slow", claim("other"));
		const peer = await awaitPeer("/repo", CHECK, "P", "me", { until: Date.now() + 250 });
		expect(peer.kind).toBe("running");
	});

	test("a failure the waiter watched arrive is reused; a failure it only found already settled is not", async () => {
		const failed = { code: 1, signal: null, timedOut: false, output: "boom" };
		claimRun("/repo", "slow", claim("other"));
		setTimeout(() => settleClaim("/repo", "slow", "other", "P", failed), 200);
		const watched = await awaitPeer("/repo", CHECK, "P", "me", { until: Date.now() + 5000 });
		expect(watched.kind === "result" && watched.result.output).toBe("boom");
		const found = await awaitPeer("/repo", CHECK, "P", "me", { until: Date.now() + 5000 });
		expect(found.kind).toBe("none");
	});

	test("a pass found already ended is reused, for its own fingerprint only", async () => {
		claimRun("/repo", "slow", claim("other"));
		settleClaim("/repo", "slow", "other", "P", PASS);
		expect((await awaitPeer("/repo", CHECK, "P", "me", { until: Date.now() + 5000 })).kind).toBe("result");
		expect((await awaitPeer("/repo", CHECK, "Q", "me", { until: Date.now() + 5000 })).kind).toBe("none");
	});
});

describe("shared runs: two gate sessions of one repo", () => {
	async function setup(timeoutSec = 60): Promise<{ fx: Fixture; a: Session; b: Session; hold: string }> {
		process.env.DONE_GATE_STOP_BUDGET_MS = "200";
		const fx = fixture({ checks: [] });
		const hold = join(fx.base, "hold");
		commitGate(fx, { checks: [{ name: "slow", command: `${countCommand(fx)}; ${waitForFile(hold)}`, paths: ["src/**"], timeoutSec }] });
		const a = session(fx, { id: "a" });
		const b = session(fx, { id: "b" });
		await a.prompt();
		await b.prompt();
		return { fx, a, b, hold };
	}

	function work(fx: Fixture, content: string): void {
		edit(fx, "src/a.ts", content);
	}

	const claimsDir = (): string => join(process.env.DONE_GATE_STATE_DIR ?? "", "claims");

	test("two sessions on one tree start one run; the second reuses its pass", async () => {
		const { fx, a, b, hold } = await setup();
		const fixed = "export const a = 2;\n";
		work(fx, fixed);
		work(fx, fixed);
		expect((await a.stop())?.reason).toContain("still running");
		await appears(fx.counter);
		expect((await b.stop())?.reason).toContain("still running");
		expect(runs(fx)).toBe(1);
		releaseCheck(hold);
		expect(await b.stop()).toBeUndefined();
		expect(runs(fx)).toBe(1);
		expect(await a.stop()).toBeUndefined();
		expect(runs(fx)).toBe(1);
	}, 30_000);

	test("a claim of a dead process does not block the second session: it runs the check itself", async () => {
		const { fx, a, b, hold } = await setup();
		const fixed = "export const a = 2;\n";
		work(fx, fixed);
		work(fx, fixed);
		expect((await a.stop())?.reason).toContain("still running");
		await appears(fx.counter);
		const dir = claimsDir();
		const [file] = readdirSync(dir);
		const record = JSON.parse(readFileSync(join(dir, file), "utf8")) as Claim;
		writeFileSync(join(dir, file), JSON.stringify({ ...record, pid: deadPid() }));
		expect((await b.stop())?.reason).toContain("still running");
		await eventually(() => runs(fx) === 2);
		releaseCheck(hold);
		expect(await b.stop()).toBeUndefined();
	}, 30_000);

	test("a claim older than the check's time limit does not block the second session", async () => {
		const { fx, a, b, hold } = await setup(5);
		const fixed = "export const a = 2;\n";
		work(fx, fixed);
		work(fx, fixed);
		expect((await a.stop())?.reason).toContain("still running");
		await appears(fx.counter);
		const dir = claimsDir();
		const [file] = readdirSync(dir);
		const record = JSON.parse(readFileSync(join(dir, file), "utf8")) as Claim;
		writeFileSync(join(dir, file), JSON.stringify({ ...record, startedAt: Date.now() - 10 * 60_000 }));
		expect((await b.stop())?.reason).toContain("still running");
		await eventually(() => runs(fx) === 2);
		releaseCheck(hold);
		expect(await b.stop()).toBeUndefined();
	}, 30_000);

	test("a tree that differs from the running claim's always runs", async () => {
		const { fx, a, b, hold } = await setup();
		work(fx, "export const a = 2;\n");
		expect((await a.stop())?.reason).toContain("still running");
		await appears(fx.counter);
		work(fx, "export const a = 3;\n");
		expect((await b.stop())?.reason).toContain("still running");
		await eventually(() => runs(fx) === 2);
		expect(readdirSync(claimsDir()).length).toBe(1);
		releaseCheck(hold);
		expect(await b.stop()).toBeUndefined();
	}, 30_000);
});

describe("shared runs: a claim whose owner stopped beating", () => {
	const aged = (file: string, ms: number): void => {
		const at = new Date(Date.now() - ms);
		utimesSync(file, at, at);
	};

	test("a claim with a live pid whose heartbeat is older than a few seconds is stale: it is not waited for", () => {
		claimRun("/repo", "slow", claim("other"));
		expect(peerClaim("/repo", CHECK, "P", "me")?.owner).toBe("other");
		aged(claimFile("/repo", "slow"), 60_000);
		expect(peerClaim("/repo", CHECK, "P", "me")).toBeUndefined();
	});

	test("the owner of a running claim keeps its heartbeat fresh", async () => {
		claimRun("/repo", "slow", claim("other"));
		const file = claimFile("/repo", "slow");
		aged(file, 4000);
		const old = statSync(file).mtimeMs;
		await eventually(() => statSync(file).mtimeMs > old + 3000, 4000);
		expect(peerClaim("/repo", CHECK, "P", "me")?.owner).toBe("other");
	}, 10_000);
});

describe("shared runs: an interactive session that waits on another session's run", () => {
	async function pair(command: (fx: Fixture, hold: string) => string): Promise<{ fx: Fixture; a: Session; b: Session; hold: string }> {
		process.env.DONE_GATE_STOP_BUDGET_MS = "200";
		const fx = fixture({ checks: [] });
		const hold = join(fx.base, "hold");
		commitGate(fx, { checks: [{ name: "slow", command: command(fx, hold), paths: ["src/**"], timeoutSec: 60 }] });
		const a = session(fx, { id: "a" });
		const b = session(fx, { id: "b", hasUI: true });
		await a.prompt();
		await b.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect((await a.stop())?.reason).toContain("still running");
		await appears(fx.counter);
		return { fx, a, b, hold };
	}

	const passedNote = (fx: Fixture): string => `done-gate: check "slow" passed in ${fx.root}.`;

	test("it is told the result like one that waits on its own run: a pass is announced", async () => {
		const { fx, b, hold } = await pair((f, h) => `${countCommand(f)}; ${waitForFile(h)}`);
		expect(await b.stop()).toBeUndefined();
		expect(outcomes(fx).at(-1)).toBe("deferred");
		releaseCheck(hold);
		await eventually(() => b.notices.includes(passedNote(fx)));
		expect(b.registered.sent).toEqual([]);
		expect(runs(fx)).toBe(1);
	}, 30_000);

	test("it is told the result like one that waits on its own run: a failure becomes one message to the agent", async () => {
		const { fx, b, hold } = await pair((f, h) => `${countCommand(f)}; ${waitForFile(h)}; echo peer-boom; exit 1`);
		expect(await b.stop()).toBeUndefined();
		releaseCheck(hold);
		await eventually(() => b.registered.sent.length === 1);
		expect(b.registered.sent[0].message.content).toContain("peer-boom");
		expect(runs(fx)).toBe(1);
	}, 30_000);

	test("when the other session's process is gone it runs the check itself and tells the result", async () => {
		const { fx, b, hold } = await pair((f, h) => `${countCommand(f)}; ${waitForFile(h)}`);
		expect(await b.stop()).toBeUndefined();
		const dir = join(process.env.DONE_GATE_STATE_DIR ?? "", "claims");
		const [file] = readdirSync(dir);
		const record = JSON.parse(readFileSync(join(dir, file), "utf8")) as Claim;
		writeFileSync(join(dir, file), JSON.stringify({ ...record, owner: "ghost", pid: deadPid() }));
		await eventually(() => runs(fx) === 2);
		releaseCheck(hold);
		await eventually(() => b.notices.includes(passedNote(fx)));
	}, 30_000);
});

describe("shared runs: a claim of a live pid that nobody beats for", () => {
	test("a second session runs the check itself instead of waiting for it", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "200";
		const fx = fixture({ checks: [] });
		const hold = join(fx.base, "hold");
		commitGate(fx, { checks: [{ name: "slow", command: `${countCommand(fx)}; ${waitForFile(hold)}`, paths: ["src/**"], timeoutSec: 60 }] });
		const a = session(fx, { id: "a" });
		const b = session(fx, { id: "b" });
		await a.prompt();
		await b.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect((await a.stop())?.reason).toContain("still running");
		await appears(fx.counter);
		const dir = join(process.env.DONE_GATE_STATE_DIR ?? "", "claims");
		const [file] = readdirSync(dir);
		const record = JSON.parse(readFileSync(join(dir, file), "utf8")) as Claim;
		writeFileSync(join(dir, file), JSON.stringify({ ...record, owner: "reused-pid" }));
		const old = new Date(Date.now() - 60_000);
		utimesSync(join(dir, file), old, old);
		expect((await b.stop())?.reason).toContain("still running");
		await eventually(() => runs(fx) === 2);
		releaseCheck(hold);
		expect(await b.stop()).toBeUndefined();
	}, 30_000);
});

describe("the whole-tree id recorded with a pass", () => {
	test("is the tree the check started on: a file written right after the check starts leaves the pass without a tree id, so the commit hook cannot reuse it", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "200";
		const fx = fixture({ checks: [] });
		const hold = join(fx.base, "hold");
		commitGate(fx, { checks: [{ name: "slow", command: `${countCommand(fx)}; mkdir -p docs; echo late >> docs/late.md; ${waitForFile(hold)}`, paths: ["src/**"], timeoutSec: 60 }] });
		const a = session(fx, { id: "a" });
		await a.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect((await a.stop())?.reason).toContain("still running");
		await appears(fx.counter);
		releaseCheck(hold);
		expect(await a.stop()).toBeUndefined();
		expect(readPassed(realpathSync(fx.root)).slow?.fingerprint).toBeDefined();
		expect(readPassed(realpathSync(fx.root)).slow?.tree).toBeUndefined();
	}, 30_000);
});
