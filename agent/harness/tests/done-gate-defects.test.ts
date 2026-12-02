import { describe, expect, test } from "bun:test";
import { readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_REFUSALS, MAX_WAITS } from "../gate/decision.ts";
import { alive, appears, commitGate, countCommand, dies, edit, fixture, git, outcomes, pidFile, pidOf, put, releaseCheck, rows, runs, session, shimGit, sibling, touch, useGateFixtures, waitForFile, withoutBash } from "./done-gate-fixture";
import type { Fixture, Session } from "./done-gate-fixture";

useGateFixtures();

const slowStatus = (seconds: number) => `for a in "$@"; do [ "$a" = status ] && sleep ${seconds}; done`;

async function stops(s: Session, count: number): Promise<string[]> {
	const decisions: string[] = [];
	for (let i = 0; i < count; i++) decisions.push((await s.stop())?.decision ?? "allowed");
	return decisions;
}

async function startHangingRun(fx: Fixture): Promise<{ s: Session; hanging: number }> {
	process.env.DONE_GATE_STOP_BUDGET_MS = "100";
	const file = pidFile(fx, "hang");
	commitGate(fx, { checks: [{ name: "hang", command: `echo $$ > "${file}"; sleep 30`, paths: ["src/**"], timeoutSec: 60 }] });
	const s = session(fx);
	await s.prompt();
	edit(fx, "src/a.ts", "export const a = 2;\n");
	expect((await s.stop())?.reason).toContain("still running");
	await appears(file);
	return { s, hanging: pidOf(file) };
}

describe("done gate defects: refusal caps", () => {
	test("(1) the same failure is refused 3 times and then passes as unsatisfied, even while the check rewrites files under its own paths", async () => {
		const fx = fixture({ checks: [{ name: "test", command: "date +%s%N > src/report.txt; echo FAIL; exit 1", paths: ["src/**"] }] });
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await stops(s, 4)).toEqual(["block", "block", "block", "allowed"]);
		expect(outcomes(fx)).toEqual(["blocked", "blocked", "blocked", "unsatisfied"]);
		expect(s.notices.some(notice => notice.includes("refused 3 times"))).toBe(true);
	}, 30_000);

	test("(2) running refusals have a cap of 30 of their own; the next stop passes as unsatisfied and the check is killed", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "50";
		const fx = fixture({ checks: [] });
		const file = pidFile(fx, "hang");
		commitGate(fx, { checks: [{ name: "hang", command: `echo $$ > "${file}"; sleep 30`, paths: ["src/**"], timeoutSec: 60 }] });
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		const first = (await s.stop())?.decision ?? "allowed";
		await appears(file);
		expect([first, ...(await stops(s, MAX_WAITS))]).toEqual([...Array<string>(MAX_WAITS).fill("block"), "allowed"]);
		expect(outcomes(fx)).toEqual([...Array<string>(MAX_WAITS).fill("running"), "unsatisfied"]);
		expect(s.notices.some(notice => notice.includes(`refused ${MAX_WAITS} times`))).toBe(true);
		expect(await dies(pidOf(file))).toBe(true);
	}, 30_000);

	test("(A1) a check slower than eight stops is still judged: its failure is reported, and after the fix the run ends fixed", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "50";
		const fx = fixture({ checks: [] });
		const release = join(fx.base, "release");
		commitGate(fx, { checks: [{ name: "suite", command: `${waitForFile(release)}; if [ -f src/BROKEN ]; then echo "FAIL: BROKEN present"; exit 1; fi; echo ok`, paths: ["src/**"], timeoutSec: 60 }] });
		const s = session(fx);
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/a.ts"), content: "x" });
		edit(fx, "src/a.ts", "export const a = 2;\n");
		edit(fx, "src/BROKEN", "x");
		for (let stop = 0; stop <= MAX_REFUSALS; stop++) expect((await s.stop())?.reason).toContain("still running");
		releaseCheck(release);
		const failed = await s.stop();
		expect(failed?.reason).toContain('check "suite" failed');
		expect(failed?.reason).toContain("FAIL: BROKEN present");
		await s.call("bash", { command: "rm src/BROKEN" });
		rmSync(join(fx.root, "src/BROKEN"));
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual([...Array<string>(MAX_REFUSALS + 1).fill("running"), "blocked", "fixed"]);
	}, 30_000);
});

describe("done gate defects: runs that have started", () => {
	const slow = (fx: Fixture, release: string, ...before: string[]) => commitGate(fx, { checks: [{ name: "slow", command: [countCommand(fx), ...before, `${waitForFile(release)}`].join("; "), paths: ["src/**"] }] });

	test("(B2) a run is restarted on the new tree when the session changed the files under its paths after the run began", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "300";
		const fx = fixture({ checks: [] });
		const release = join(fx.base, "release");
		const first = pidFile(fx, "first");
		slow(fx, release, `[ -f "${first}" ] || echo $$ > "${first}"`);
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect((await s.stop())?.reason).toContain("still running");
		await appears(first);
		expect(runs(fx)).toBe(1);
		await s.call("edit", { path: join(fx.root, "src/a.ts") });
		edit(fx, "src/a.ts", "export const a = 3;\n");
		expect((await s.stop())?.reason).toContain("still running");
		expect(runs(fx)).toBe(2);
		expect(await dies(pidOf(first))).toBe(true);
		releaseCheck(release);
		expect(await s.stop()).toBeUndefined();
		expect(runs(fx)).toBe(2);
		expect(outcomes(fx)).toEqual(["running", "running", "pass"]);
	}, 30_000);

	test("(B2) a tool call that left the files under the check's paths alone does not restart its run", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "300";
		const fx = fixture({ checks: [] });
		const release = join(fx.base, "release");
		slow(fx, release);
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect((await s.stop())?.reason).toContain("still running");
		await s.call("edit", { path: join(fx.root, "docs/b.md") });
		edit(fx, "docs/b.md", "# changed\n");
		expect((await s.stop())?.reason).toContain("still running");
		expect(runs(fx)).toBe(1);
		releaseCheck(release);
		expect(await s.stop()).toBeUndefined();
		expect(runs(fx)).toBe(1);
	}, 30_000);

	test("(B2) a check that hangs on an intermediate tree is restarted once the session removed the cause", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "300";
		const fx = fixture({ checks: [] });
		commitGate(fx, { checks: [{ name: "test", command: "if [ -f src/HANG ]; then sleep 60; fi; echo ok", paths: ["src/**"], timeoutSec: 4 }] });
		const s = session(fx);
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/a.ts"), content: "x" });
		edit(fx, "src/a.ts", "export const a = 2;\n");
		edit(fx, "src/HANG", "x");
		expect((await s.stop())?.reason).toContain("still running");
		await s.call("bash", { command: "rm src/HANG" });
		rmSync(join(fx.root, "src/HANG"));
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["running", "pass"]);
	}, 30_000);

	test("(B2) a check that writes under its own paths is not restarted while it runs, and runs once more when it ends on a tree it changed", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "300";
		const fx = fixture({ checks: [] });
		const release = join(fx.base, "release");
		slow(fx, release, "echo generated > src/gen.txt");
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect((await s.stop())?.reason).toContain("still running");
		expect((await s.stop())?.reason).toContain("still running");
		expect(runs(fx)).toBe(1);
		releaseCheck(release);
		expect(await s.stop()).toBeUndefined();
		expect(runs(fx)).toBe(2);
		expect(outcomes(fx)).toEqual(["running", "running", "pass"]);
		expect(rows(fx)[2].warnings).toBeUndefined();
	}, 30_000);

	test("(B1) a write under the check's paths that no tool call of the session made is not taken for the check's own: the check runs on the tree it left", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "300";
		const fx = fixture({ checks: [] });
		const release = join(fx.base, "release");
		slow(fx, release, 'if grep -q BROKEN src/a.ts; then echo "FAIL: a.ts is broken"; exit 1; fi');
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect((await s.stop())?.reason).toContain("still running");
		edit(fx, "src/a.ts", "BROKEN\n");
		releaseCheck(release);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain('check "slow" failed');
		expect(refused?.reason).toContain("a.ts is broken");
		expect(runs(fx)).toBe(2);
		expect(outcomes(fx)).toEqual(["running", "blocked"]);
		expect(s.notices.some(notice => notice.includes("own paths"))).toBe(false);
	}, 30_000);

	test("(B1) a check that writes the same files on every run converges: its second run is accepted without a warning", async () => {
		const fx = fixture({ checks: [] });
		commitGate(fx, { checks: [{ name: "gen", command: `${countCommand(fx)}; echo generated > src/gen.txt`, paths: ["src/**"] }] });
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(runs(fx)).toBe(2);
		expect(rows(fx)[0].warnings).toBeUndefined();
		expect(s.notices.filter(notice => notice.includes("own paths"))).toEqual([]);

		git(fx.root, "checkout", "--", "src/a.ts");
		const later = session(fx, { id: "s2" });
		await later.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await later.stop()).toBeUndefined();
		expect(outcomes(fx).at(-1)).toBe("pass");
		expect(runs(fx)).toBe(2);
	}, 30_000);

	test("(B1) a check that changes the tree on every run is self-writing: its second result is accepted with a warning naming it, and the tree it left is what counts as passed", async () => {
		const fx = fixture({ checks: [] });
		commitGate(fx, { checks: [{ name: "stamp", command: `${countCommand(fx)}; wc -l < "${fx.counter}" > src/stamp.txt`, paths: ["src/**"] }] });
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(runs(fx)).toBe(2);
		expect(s.notices.filter(notice => notice.includes('"stamp"') && notice.includes("own paths"))).toHaveLength(1);
		expect(rows(fx)[0].warnings).toHaveLength(1);
		await s.prompt();
		expect(await s.stop()).toBeUndefined();
		expect(runs(fx)).toBe(2);
	}, 30_000);

	test("(B1) a check that passes and leaves a tree it then fails on is refused with its failure", async () => {
		const fx = fixture({ checks: [] });
		commitGate(fx, { checks: [{ name: "once", command: 'if [ -f src/gen.txt ]; then echo "FAIL: gen.txt exists"; exit 1; fi; echo generated > src/gen.txt', paths: ["src/**"] }] });
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		const refused = await s.stop();
		expect(refused?.reason).toContain('check "once" failed');
		expect(refused?.reason).toContain("FAIL: gen.txt exists");
	}, 30_000);
});

describe("done gate defects: baselines", () => {
	test("(3) what happens between two runs is not blamed on the next run", async () => {
		const fx = fixture({ checks: [{ name: "check", command: "test ! -f src/BROKEN", paths: ["src/**"] }] });
		const s = session(fx);
		await s.prompt();
		await s.call("edit", { path: join(fx.root, "src/a.ts") });
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		put(fx.root, { "src/BROKEN": "x" });
		git(fx.root, "add", "-A");
		git(fx.root, "commit", "-qm", "user change");
		await s.prompt();
		await s.call("read", { path: join(fx.root, "src/a.ts") });
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["pass", "clean"]);
		expect(rows(fx)[1].changed).toBe(0);
	}, 30_000);

	test("(5) a failed baseline is not retried within the run", async () => {
		const fx = fixture({ checks: [{ name: "check", command: "exit 1", paths: ["src/**"] }] });
		const statusCalls = join(fx.base, "status-calls");
		shimGit(fx, `for a in "$@"; do if [ "$a" = status ]; then echo x >> "${statusCalls}"; exit 1; fi; done`);
		const s = session(fx);
		await s.prompt();
		await s.call("bash", { command: "ls" });
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["error"]);
		expect(await s.stop()).toBeUndefined();
		expect(readFileSync(statusCalls, "utf8").trim().split("\n")).toHaveLength(1);
	}, 30_000);

	test("(6) a handler returns at its deadline, the baseline keeps going and is recorded as late", async () => {
		process.env.DONE_GATE_HANDLER_DEADLINE_MS = "400";
		const fx = fixture({ checks: [{ name: "check", command: "exit 1", paths: ["src/**"] }] });
		shimGit(fx, slowStatus(1.5));
		const s = session(fx);
		let began = Date.now();
		await s.prompt();
		expect(Date.now() - began).toBeLessThan(1200);
		began = Date.now();
		await s.call("write", { path: join(fx.root, "src/a.ts"), content: "x" });
		expect(Date.now() - began).toBeLessThan(1200);
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["error"]);
		expect(rows(fx)[0].error).toContain("late");
	}, 30_000);

	test("(6) the repos one tool call touches are baselined concurrently under one deadline", async () => {
		const gate = { checks: [{ name: "check", command: "true", paths: ["src/**"] }] };
		const fx = fixture(gate);
		const other = sibling(fx, "other", gate);
		shimGit(fx, slowStatus(2));
		const s = session(fx);
		const began = Date.now();
		await s.call("write", { path: join(other, "src/a.ts"), content: "x" });
		expect(Date.now() - began).toBeLessThan(3000);
	}, 30_000);

	test("(7) a very large file is fingerprinted by size and mtime, so baselining does not read it", async () => {
		const fx = fixture({ checks: [{ name: "check", command: "true", paths: ["src/**"] }] });
		const big = join(fx.root, "data.bin");
		writeFileSync(big, "");
		truncateSync(big, 6 * 1024 ** 3);
		const s = session(fx);
		const began = Date.now();
		await s.prompt();
		expect(Date.now() - began).toBeLessThan(2000);
	}, 30_000);
});

describe("done gate defects: evidence", () => {
	const gate = { evidence: [{ name: "docs", paths: ["**/*.md"], dir: ".omp/verify/runs" }] };
	const files = { "src/a.ts": "export const a = 1;\n", "docs/b.md": "# b\n", ".omp/verify/features.json": JSON.stringify([{ id: "docs", paths: ["docs/**"], proof: "log" }]) };

	test("(4) a file under the entry's own dir never counts as a changed file for that entry", async () => {
		const fx = fixture(gate, files);
		const s = session(fx);
		await s.prompt();
		edit(fx, "docs/b.md", "# b changed\n");
		expect((await s.stop())?.decision).toBe("block");
		put(fx.root, { ".omp/verify/runs/run1/report.md": "drove it\n" });
		const blocked = await s.stop();
		expect(blocked?.decision).toBe("block");
		expect(blocked?.reason).not.toContain("report.md");
		expect(blocked?.reason).toContain('feature "docs" (log): no manifest.json');
	}, 30_000);

	test("(4) a waiver under the entry's own dir can be satisfied by the waiver itself", async () => {
		const now = Date.now();
		const fx = fixture(gate, files);
		const s = session(fx);
		await s.prompt();
		edit(fx, "docs/b.md", "# b changed\n");
		touch(join(fx.root, "docs/b.md"), now - 60_000);
		expect((await s.stop())?.decision).toBe("block");
		put(fx.root, { ".omp/verify/runs/waiver-docs.md": "The surface cannot be driven here.\n" });
		touch(join(fx.root, ".omp/verify/runs/waiver-docs.md"), now - 30_000);
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["blocked", "waived"]);
	}, 30_000);
});

describe("done gate defects: notices and errors", () => {
	test("(8) when bash cannot be started the gate logs error and allows the stop", async () => {
		const fx = fixture({ checks: [{ name: "check", command: "true", paths: ["src/**"] }] });
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		withoutBash(fx);
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["error"]);
		expect(rows(fx)[0].error).toContain("bash");
		expect(s.notices.some(notice => notice.includes("not enforced"))).toBe(true);
	}, 30_000);

	test("(9) the not-enforced notice is not sent on a stop that is refused", async () => {
		const failing = fixture({ checks: [{ name: "check", command: "exit 1", paths: ["src/**"] }] });
		const broken = sibling(failing, "broken", "{ not json");
		const s = session(failing, { cwd: broken });
		await s.prompt();
		await s.call("edit", { path: join(failing.root, "src/a.ts") });
		edit(failing, "src/a.ts", "export const a = 2;\n");
		expect((await s.stop())?.decision).toBe("block");
		expect(s.notices.filter(notice => notice.includes("not enforced"))).toEqual([]);
		expect(rows(failing)[0].error).toContain("gate.json");
	}, 30_000);
});

describe("done gate defects: what a check leaves behind", () => {
	test("(10) a session switch frees the session's state and cancels its running checks", async () => {
		const fx = fixture({ checks: [] });
		const { s, hanging } = await startHangingRun(fx);
		expect(alive(hanging)).toBe(true);
		await s.switchSession();
		expect(await dies(hanging)).toBe(true);
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx).at(-1)?.repos).toEqual([]);
	}, 30_000);

	test("(13) session_shutdown cancels running checks", async () => {
		const fx = fixture({ checks: [] });
		const { s, hanging } = await startHangingRun(fx);
		expect(alive(hanging)).toBe(true);
		await s.shutdown();
		expect(await dies(hanging)).toBe(true);
	}, 30_000);

	test("(11) a process a check leaves running in the background is killed when the run ends", async () => {
		const fx = fixture({ checks: [] });
		const background = pidFile(fx, "background");
		commitGate(fx, { checks: [{ name: "check", command: `sleep 120 & echo $! > "${background}"; echo started`, paths: ["src/**"] }] });
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(await dies(pidOf(background))).toBe(true);
	}, 30_000);

	test("(13) a timeout keeps the output so far and kills everything the check started", async () => {
		const fx = fixture({ checks: [] });
		const background = pidFile(fx, "background");
		commitGate(fx, { checks: [{ name: "slow", command: `echo out-$((40+2)); sleep 30 & echo $! > "${background}"; wait`, paths: ["src/**"], timeoutSec: 1 }] });
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		const blocked = await s.stop();
		expect(blocked?.reason).toContain("timed out after 1s");
		expect(blocked?.reason).toContain("out-42");
		expect(await dies(pidOf(background))).toBe(true);
	}, 30_000);

	test("(13) a sub-agent's session_start and tool_call track nothing for the session", async () => {
		const fx = fixture({ checks: [{ name: "check", command: "exit 1", paths: ["src/**"] }] });
		const s = session(fx);
		const sub = s.as("sub");
		await sub.prompt();
		await sub.prompt();
		await sub.call("write", { path: join(fx.root, "src/a.ts"), content: "x" });
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[0].repos).toEqual([]);
	}, 30_000);
});
