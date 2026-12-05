import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stopBudgetMs, stopDeadlineMs } from "../gate/deadline.ts";
import { MAX_REFUSALS } from "../gate/decision.ts";
import { appears, commitGate, countCommand, dies, edit, fixture, outcomes, pidFile, pidOf, put, refusedFor, releaseCheck, rows, runs, session, shimGit, sibling, useGateFixtures, waitForFile } from "./done-gate-fixture";
import type { Fixture, Session } from "./done-gate-fixture";

useGateFixtures({ noComments: true, mistakes: true });

const realNow = Date.now;
afterEach(() => {
	Date.now = realNow;
});

const gateOf = (command: string, timeoutSec?: number) => ({ checks: [{ name: "check", command, paths: ["src/**"], ...(timeoutSec === undefined ? {} : { timeoutSec }) }] });
const NO_BROKEN = "test ! -f src/BROKEN";
const RUNS_PATH = join(import.meta.dir, "../gate/runs.ts");

const breakIn = (root: string) => put(root, { "src/BROKEN": "x" });
const fixIn = (root: string) => rmSync(join(root, "src/BROKEN"));
const attempts = (fx: Fixture) => `echo x >> "${fx.counter}"; echo "attempt $(wc -l < "${fx.counter}")"; ${NO_BROKEN}`;

async function stops(s: Session, count: number): Promise<string[]> {
	const decisions: string[] = [];
	for (let i = 0; i < count; i++) decisions.push((await s.stop())?.decision ?? "allowed");
	return decisions;
}

async function hangingRun(fx: Fixture): Promise<{ s: Session; hanging: number }> {
	process.env.DONE_GATE_STOP_BUDGET_MS = "100";
	const file = pidFile(fx, "hang");
	commitGate(fx, gateOf(`echo $$ > "${file}"; sleep 30`, 60));
	const s = session(fx);
	await s.prompt();
	edit(fx, "src/a.ts", "export const a = 2;\n");
	expect((await s.stop())?.reason).toContain("still running");
	return { s, hanging: pidOf(file) };
}

function firstStatusSlow(fx: Fixture, seconds: number): string {
	const marker = join(fx.base, "status-seen");
	const done = join(fx.base, "status-done");
	const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
	shimGit(fx, `for a in "$@"; do if [ "$a" = status ] && [ ! -f "${marker}" ]; then : > "${marker}"; sleep ${seconds}; "${realGit}" "$@"; rc=$?; : > "${done}"; exit $rc; fi; done`);
	return done;
}

describe("done gate lifecycle: where a run starts", () => {
	test("(C2) a change made after the session's first events and before its first prompt is not blamed on the first run", async () => {
		const fx = fixture(gateOf(NO_BROKEN));
		const s = session(fx);
		await s.call("bash", { command: "pwd" });
		breakIn(fx.root);
		await s.prompt();
		await s.call("read", { path: join(fx.root, "src/a.ts") });
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["clean"]);
		expect(rows(fx)[0].changed).toBe(0);
	}, 30_000);

	test("(C2) a change made before the first event of the session is not blamed on the first run either", async () => {
		const fx = fixture(gateOf(NO_BROKEN));
		const s = session(fx);
		breakIn(fx.root);
		await s.prompt();
		await s.call("read", { path: join(fx.root, "src/a.ts") });
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["clean"]);
	}, 30_000);

	test("(C2) after a run the operator interrupted, the next prompt judges only what that run changed", async () => {
		const fx = fixture(gateOf(NO_BROKEN));
		const s = session(fx);
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/a.ts"), content: "x" });
		edit(fx, "src/a.ts", "export const a = 2;\n");
		breakIn(fx.root);
		expect((await s.stop())?.reason).toContain('check "check" failed');
		await s.prompt();
		await s.call("edit", { path: join(fx.root, "docs/b.md") });
		edit(fx, "docs/b.md", "# changed\n");
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["blocked", "pass"]);
		expect(rows(fx)[1].changed).toBe(1);
	}, 30_000);

	test("(A2) after an interrupted run the same failure is refused 3 times again: its streak is not carried over", async () => {
		const fx = fixture(gateOf("echo FAIL; exit 1"));
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await stops(s, 2)).toEqual(["block", "block"]);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 3;\n");
		expect(await stops(s, 4)).toEqual(["block", "block", "block", "allowed"]);
		expect(outcomes(fx)).toEqual(["blocked", "blocked", "blocked", "blocked", "blocked", "unsatisfied"]);
	}, 30_000);

	test("(A2) after an interrupted run the refusal count starts at zero: the next run is refused 8 times again", async () => {
		const fx = fixture({ checks: [] });
		commitGate(fx, gateOf(attempts(fx)));
		const s = session(fx);
		await s.prompt();
		breakIn(fx.root);
		expect(await stops(s, 6)).toEqual(Array<string>(6).fill("block"));
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await stops(s, MAX_REFUSALS + 1)).toEqual([...Array<string>(MAX_REFUSALS).fill("block"), "allowed"]);
		expect(outcomes(fx).at(-1)).toBe("unsatisfied");
	}, 30_000);

	test("(C2) before_agent_start with a reason other than prompt does not start a run", async () => {
		const fx = fixture(gateOf(NO_BROKEN));
		const s = session(fx);
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/a.ts"), content: "x" });
		breakIn(fx.root);
		await s.registered.handlers.before_agent_start?.({ reason: "revive" }, s.ctx);
		expect((await s.stop())?.reason).toContain('check "check" failed');
		expect(outcomes(fx)).toEqual(["blocked"]);
	}, 30_000);
});

describe("done gate lifecycle: the continuation after a refusal", () => {
	test("a prompt whose text is the gate's last refusal does not start a run: the fixed stop is fixed and the refusal count carries on", async () => {
		const fx = fixture(gateOf(NO_BROKEN));
		const s = session(fx);
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/a.ts"), content: "x" });
		breakIn(fx.root);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		fixIn(fx.root);
		await s.resume(refused?.reason ?? "");
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["blocked", "fixed"]);
	}, 30_000);

	test("the refusal count and the same-failure streak carry on through the continuation prompts, so a run is still refused at most 8 times", async () => {
		const fx = fixture({ checks: [] });
		commitGate(fx, gateOf(attempts(fx)));
		const s = session(fx);
		await s.prompt();
		breakIn(fx.root);
		const decisions: string[] = [];
		for (let i = 0; i <= MAX_REFUSALS; i++) {
			const refused = await s.stop();
			decisions.push(refused?.decision ?? "allowed");
			if (refused) await s.resume(refused.reason);
		}
		expect(decisions).toEqual([...Array<string>(MAX_REFUSALS).fill("block"), "allowed"]);
		expect(outcomes(fx).at(-1)).toBe("unsatisfied");
	}, 30_000);

	test("a prompt with any other text starts a new run: what the fix left is the baseline and the stop is pass, not fixed", async () => {
		const fx = fixture(gateOf(NO_BROKEN));
		const s = session(fx);
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/a.ts"), content: "x" });
		breakIn(fx.root);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		fixIn(fx.root);
		await s.prompt(`${refused?.reason}\nplus the user's own words`);
		await s.call("edit", { path: join(fx.root, "docs/b.md") });
		edit(fx, "docs/b.md", "# changed\n");
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["blocked", "pass"]);
	}, 30_000);

	test("a prompt carrying no text starts a new run even right after a refusal", async () => {
		const fx = fixture(gateOf(NO_BROKEN));
		const s = session(fx);
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/a.ts"), content: "x" });
		breakIn(fx.root);
		expect((await s.stop())?.decision).toBe("block");
		fixIn(fx.root);
		await s.prompt();
		await s.call("edit", { path: join(fx.root, "docs/b.md") });
		edit(fx, "docs/b.md", "# changed\n");
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["blocked", "pass"]);
	}, 30_000);
});

describe("done gate lifecycle: what continues a run and what starts one", () => {
	const gate = gateOf(NO_BROKEN);

	test("(R-F1) a steering message in the middle of a run does not start a new run: the break made before it is refused", async () => {
		const fx = fixture(gate);
		const s = session(fx);
		await s.prompt("add the flag");
		await s.call("write", { path: join(fx.root, "src/a.ts"), content: "x" });
		breakIn(fx.root);
		await s.steer("Also create docs/c.md");
		await s.call("write", { path: join(fx.root, "docs/c.md"), content: "# c\n" });
		put(fx.root, { "docs/c.md": "# c\n" });
		expect((await s.stop())?.reason).toContain('check "check" failed');
		expect(outcomes(fx)).toEqual(["blocked"]);
	}, 30_000);

	test("(R-F1) an excuse comment added before a steering message is still refused at the stop", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt("add the flag");
		await s.editFile("src/a.ts", "// TODO: remove this hack later\nexport const a = 1;\n");
		await s.steer("also create src/b.ts");
		await s.editFile("src/b.ts", "export const b = 2;\n");
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		refusedFor(refused?.reason, "escape:comment", fx);
	}, 30_000);

	test("(R-F1) a steering message in the continuation after a refusal leaves the run in place: the fix is judged as fixed", async () => {
		const fx = fixture(gate);
		const s = session(fx);
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/a.ts"), content: "x" });
		breakIn(fx.root);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		await s.resume(refused?.reason ?? "");
		await s.steer("and keep it short");
		fixIn(fx.root);
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["blocked", "fixed"]);
	}, 30_000);

	const starts: [string, (s: Session) => Promise<void>][] = [
		["a prompt", s => s.prompt("fix b")],
		["an agent loop with no before_agent_start (a /mistake or advisor turn)", s => s.agentStart()],
	];
	for (const [name, start] of starts) {
		test(`(R-F8) ${name} starts a run that baselines every repo the session has seen: a change made there by bash is judged`, async () => {
			const fx = fixture(gate);
			const other = sibling(fx, "other", gate);
			const s = session(fx);
			await s.prompt("look at the other repo");
			await s.bash(`cd ${other} && git log --oneline`);
			expect(await s.stop()).toBeUndefined();
			await start(s);
			await s.bash(`touch ${other}/src/BROKEN`);
			const refused = await s.stop();
			expect(refused?.reason).toContain(`check "check" failed in ${other}`);
		}, 30_000);
	}

	test("(R-F8) an agent_start of a worker session starts no run in the main session", async () => {
		const fx = fixture(gate);
		const s = session(fx);
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/a.ts"), content: "x" });
		breakIn(fx.root);
		await s.as("sub").agentStart();
		expect((await s.stop())?.reason).toContain('check "check" failed');
		expect(outcomes(fx)).toEqual(["blocked"]);
	}, 30_000);

	test("a loop that resumes after the host waited for background jobs (agent_end with willContinue and awaitingAsyncWork, then agent_start with no before_agent_start) continues the same run", async () => {
		const fx = fixture(gate);
		const s = session(fx);
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/a.ts"), content: "x" });
		breakIn(fx.root);
		await s.agentEnd({ willContinue: true, awaitingAsyncWork: true });
		await s.agentStart();
		expect((await s.stop())?.reason).toContain('check "check" failed');
		expect(outcomes(fx)).toEqual(["blocked"]);
	}, 30_000);

	test("a loop that starts after a terminal agent_end starts a new run: what was broken before it is not blamed on it", async () => {
		const fx = fixture(gate);
		const s = session(fx);
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/a.ts"), content: "x" });
		breakIn(fx.root);
		await s.agentEnd();
		await s.agentStart();
		await s.call("read", { path: join(fx.root, "src/a.ts") });
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["clean"]);
	}, 30_000);

	test("a prompt that arrives while the host waits for background jobs starts a new run", async () => {
		const fx = fixture(gate);
		const s = session(fx);
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/a.ts"), content: "x" });
		breakIn(fx.root);
		await s.agentEnd({ willContinue: true, awaitingAsyncWork: true });
		await s.prompt("something else");
		await s.call("read", { path: join(fx.root, "src/a.ts") });
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["clean"]);
	}, 30_000);
});

describe("done gate lifecycle: a check that writes under its own paths", () => {
	test("a check that rewrites a changing file on every run is accepted on its second run with a warning naming it, and is not run again at the next stop", async () => {
		const fx = fixture({ checks: [] });
		commitGate(fx, { checks: [{ name: "stamp", command: `${countCommand(fx)}; wc -l < "${fx.counter}" > src/stamp.txt`, paths: ["src/**"] }] });
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(runs(fx)).toBe(2);
		expect(s.notices.filter(notice => notice.includes('"stamp"') && notice.includes("own paths"))).toHaveLength(1);
		expect(rows(fx)[0].warnings).toHaveLength(1);
		expect(outcomes(fx)).toEqual(["pass"]);
		await s.prompt();
		expect(await s.stop()).toBeUndefined();
		expect(runs(fx)).toBe(2);
	}, 30_000);
});

describe("done gate lifecycle: the repos a session has seen", () => {
	const gate = gateOf(NO_BROKEN);

	async function firstRun(fx: Fixture, other: string): Promise<Session> {
		const s = session(fx);
		await s.prompt();
		await s.call("write", { path: join(other, "src/a.ts"), content: "x" });
		edit(fx, "docs/b.md", "# changed\n");
		put(other, { "src/a.ts": "export const a = 2;\n" });
		expect(await s.stop()).toBeUndefined();
		return s;
	}

	test("(C1) a repo seen in run 1 is baselined again when run 2 starts: a change made to it by no tool call of the run is judged", async () => {
		const fx = fixture(gate);
		const other = sibling(fx, "other", gate);
		const s = await firstRun(fx, other);
		await s.prompt();
		await s.call("read", { path: join(fx.root, "src/a.ts") });
		breakIn(other);
		const refused = await s.stop();
		expect(refused?.reason).toContain(`check "check" failed in ${other}`);
		expect(rows(fx)[1].outcome[other]).toBe("blocked");
	}, 30_000);

	test("(C1) a repo seen in run 1 and changed in run 2 only through a bash command with cd <repo> && ... and no cwd input is judged in run 2", async () => {
		const fx = fixture(gate);
		const other = sibling(fx, "other", gate);
		const s = await firstRun(fx, other);
		await s.prompt();
		await s.call("bash", { command: `cd ${other} && touch src/BROKEN` });
		breakIn(other);
		const refused = await s.stop();
		expect(refused?.reason).toContain(`check "check" failed in ${other}`);
		expect(rows(fx)[1].outcome[other]).toBe("blocked");
	}, 30_000);

	test("(C1) a repo a run 1 never saw and a run 2 changes by an earlier break is not blamed on run 2: it was baselined at the prompt", async () => {
		const fx = fixture(gate);
		const other = sibling(fx, "other", gate);
		const s = await firstRun(fx, other);
		breakIn(other);
		await s.prompt();
		await s.call("read", { path: join(fx.root, "src/a.ts") });
		put(other, { "docs/b.md": "# changed\n" });
		expect(await s.stop()).toBeUndefined();
		expect(rows(fx)[1].outcome[other]).toBe("pass");
	}, 30_000);

	const forms: [string, (other: string) => string][] = [
		["cd with an absolute path", other => `cd ${other} && touch src/BROKEN`],
		["cd with a relative path", () => "cd ../other && touch src/BROKEN"],
		["cd inside a subshell", other => `true; (cd ${other} && touch src/BROKEN)`],
		["pushd", other => `pushd ${other} >/dev/null && touch src/BROKEN`],
		["git -C", other => `git -C ${other} mv src/a.ts src/BROKEN`],
	];
	for (const [name, command] of forms) {
		test(`(C1) the bash directory scan baselines the target of ${name} before the command runs`, async () => {
			const fx = fixture(gate);
			const other = sibling(fx, "other", gate);
			const s = session(fx);
			await s.prompt();
			await s.call("bash", { command: command(other) });
			breakIn(other);
			const refused = await s.stop();
			expect(refused?.reason).toContain(`check "check" failed in ${other}`);
			expect(rows(fx)[0].outcome[other]).toBe("blocked");
		}, 30_000);
	}

	const quoted: [string, (other: string) => string][] = [
		["a double-quoted string", other => `echo "cd ${other} is the other repo"`],
	];
	for (const [name, command] of quoted) {
		test(`(C1) the bash directory scan ignores a cd inside ${name}`, async () => {
			const fx = fixture(gate);
			const other = sibling(fx, "other", gate);
			const s = session(fx);
			await s.prompt();
			await s.call("bash", { command: command(other) });
			breakIn(other);
			expect(await s.stop()).toBeUndefined();
			expect(rows(fx)[0].repos).toEqual([fx.root]);
		}, 30_000);
	}
});

describe("done gate lifecycle: a repo the session reached only through bash", () => {
	const gate = gateOf(NO_BROKEN);
	const counted = (fx: Fixture) => gateOf(`${countCommand(fx)}; ${NO_BROKEN}`);

	test("(U10) a read-only bash command in a second repo whose tree another session keeps changing runs none of that repo's checks, in this run or the next", async () => {
		const fx = fixture(gate);
		const other = sibling(fx, "other", counted(fx));
		put(other, { "src/a.ts": "export const a = 2;\n" });
		const s = session(fx);
		await s.prompt();
		await s.bash(`ls ${other}/src && awk 'NR == 1' ${other}/src/a.ts`);
		put(other, { "src/a.ts": "export const a = 3;\n" });
		breakIn(other);
		expect(await s.stop()).toBeUndefined();
		expect(runs(fx)).toBe(0);
		expect(rows(fx)[0].repos).toEqual([fx.root]);
		await s.prompt();
		await s.call("read", { path: join(fx.root, "src/a.ts") });
		put(other, { "src/c.ts": "export const c = 1;\n" });
		expect(await s.stop()).toBeUndefined();
		expect(runs(fx)).toBe(0);
		expect(rows(fx)[1].repos).toEqual([fx.root]);
	}, 30_000);

	test("(U10) a bash command that writes a file in the second repo gets that repo checked", async () => {
		const fx = fixture(gate);
		const other = sibling(fx, "other", counted(fx));
		const s = session(fx);
		await s.prompt();
		await s.bash(`printf 'x' > ${other}/src/BROKEN`);
		const refused = await s.stop();
		expect(refused?.reason).toContain(`check "check" failed in ${other}`);
		expect(rows(fx)[0].outcome[other]).toBe("blocked");
	}, 30_000);

	test("(U10) the stages of a repo reached only through bash judge the files the session's commands wrote, not another session's edits there", async () => {
		const fx = fixture(gate);
		const other = sibling(fx, "other", undefined);
		const s = session(fx);
		await s.prompt();
		await s.bash(`printf '// workaround for the broken parser\\nexport const g = 1;\\n' > ${other}/src/gen.ts`);
		put(other, { "src/a.ts": "// workaround for the broken parser\nexport const a = 2;\n" });
		const refused = await s.stop();
		refusedFor(refused?.reason, "escape:comment", fx);
		expect(refused?.reason).toContain("src/gen.ts");
		expect(refused?.reason).not.toContain("src/a.ts");
	}, 30_000);

	test("(U10) a bash command that goes on as a background job counts every change in the repo it reached", async () => {
		const fx = fixture(gate);
		const other = sibling(fx, "other", counted(fx));
		const s = session(fx);
		await s.prompt();
		const input = { command: `cd ${other} && sleep 1 && touch src/BROKEN`, async: true };
		await s.call("bash", input);
		await s.result("bash", input, { details: { async: { state: "running", jobId: "bg_1", type: "bash" } } });
		breakIn(other);
		const refused = await s.stop();
		expect(refused?.reason).toContain(`check "check" failed in ${other}`);
	}, 30_000);
});

describe("done gate lifecycle: a failed baseline", () => {
	test("(F5) a baseline that failed is not retried for that repo within 10 minutes, across runs, and each stop logs error once", async () => {
		process.env.DONE_GATE_BASELINE_BUDGET_MS = "200";
		const fx = fixture(gateOf("exit 1"));
		const calls = join(fx.base, "status-calls");
		const statusCalls = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").length : 0);
		shimGit(fx, `for a in "$@"; do if [ "$a" = status ]; then echo x >> "${calls}"; sleep 3; fi; done`);
		const s = session(fx);
		await s.prompt();
		await s.call("edit", { path: join(fx.root, "src/a.ts") });
		edit(fx, "src/a.ts", "export const a = 2;\n");
		let began = Date.now();
		expect(await s.stop()).toBeUndefined();
		expect(Date.now() - began).toBeLessThan(1500);
		expect(outcomes(fx)).toEqual(["error"]);
		expect(statusCalls()).toBe(1);

		Date.now = () => realNow() + 9 * 60_000;
		began = Date.now();
		await s.prompt();
		await s.call("edit", { path: join(fx.root, "src/a.ts") });
		edit(fx, "src/a.ts", "export const a = 3;\n");
		expect(await s.stop()).toBeUndefined();
		expect(Date.now() - began).toBeLessThan(1500);
		expect(outcomes(fx)).toEqual(["error", "error"]);
		expect(rows(fx)[1].error).toContain("not tried again for 10 minutes");
		expect(statusCalls()).toBe(1);

		Date.now = () => realNow() + 10 * 60_000 + 1000;
		await s.prompt();
		expect(statusCalls()).toBe(2);
	}, 30_000);
});

describe("done gate lifecycle: the stop's hard deadline", () => {
	test("(D1) the whole stop handler returns within its deadline when two gated repos have slow snapshots; both are error, not a refusal", async () => {
		process.env.DONE_GATE_STOP_DEADLINE_MS = "700";
		process.env.DONE_GATE_STOP_BUDGET_MS = "400";
		const gate = gateOf("exit 1");
		const fx = fixture(gate);
		const other = sibling(fx, "other", gate);
		const slow = join(fx.base, "slow");
		shimGit(fx, `if [ -f "${slow}" ]; then for a in "$@"; do [ "$a" = status ] && sleep 6; done; fi`);
		const s = session(fx);
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/a.ts"), content: "x" });
		await s.call("write", { path: join(other, "src/a.ts"), content: "x" });
		edit(fx, "src/a.ts", "export const a = 2;\n");
		put(other, { "src/a.ts": "export const a = 2;\n" });
		writeFileSync(slow, "");
		const began = Date.now();
		const result = await s.stop();
		expect(Date.now() - began).toBeLessThan(2500);
		expect(result).toBeUndefined();
		expect(rows(fx)).toHaveLength(1);
		expect(rows(fx)[0].outcome).toEqual({ [fx.root]: "error", [other]: "error" });
		expect(rows(fx)[0].error).toContain("ran out of its 0.7 s");
	}, 30_000);
});

describe("done gate lifecycle: leaving a session", () => {
	for (const leave of ["branch", "switchSession"] as const) {
		const event = leave === "branch" ? "session_branch" : "session_switch";
		test(`(F1) ${event} cancels the running checks and frees the session's state, waiver included`, async () => {
			const fx = fixture({ checks: [] });
			const { s, hanging } = await hangingRun(fx);
			await s.command("gate-ok", "before leaving");
			expect(await s[leave]()).toBeUndefined();
			expect(await dies(hanging)).toBe(true);
			expect(await s.stop()).toBeUndefined();
			expect(rows(fx).at(-1)?.repos).toEqual([]);
			expect(rows(fx).at(-1)?.waiver).toBeUndefined();
			await s.prompt();
			edit(fx, "src/a.ts", "export const a = 3;\n");
			expect((await s.stop())?.reason).toContain("still running");
		}, 30_000);
	}

	test("a running check is cancelled when the host process exits", async () => {
		const fx = fixture({ checks: [] });
		const file = pidFile(fx, "orphan");
		const host = join(fx.base, "host.ts");
		writeFileSync(
			host,
			[
				`import { startRun } from ${JSON.stringify(RUNS_PATH)};`,
				`import { existsSync } from "node:fs";`,
				`startRun(process.argv[2], process.argv[3], 60);`,
				`while (!existsSync(process.argv[4])) await Bun.sleep(10);`,
				`process.exit(0);`,
			].join("\n"),
		);
		const proc = Bun.spawn([process.execPath, host, fx.root, `echo $$ > "${file}"; sleep 30`, file], { stdout: "ignore", stderr: "pipe" });
		expect(await proc.exited).toBe(0);
		await appears(file);
		expect(await dies(pidOf(file))).toBe(true);
	}, 30_000);
});

describe("done gate lifecycle: deadline values", () => {
	test("the stop budget and the stop deadline stay under the host's 30 s cut, whatever the override, and the budget fits in the deadline", () => {
		expect(stopBudgetMs()).toBeLessThan(30_000);
		expect(stopDeadlineMs()).toBeLessThan(30_000);
		expect(stopBudgetMs()).toBeLessThanOrEqual(stopDeadlineMs());
		process.env.DONE_GATE_STOP_BUDGET_MS = "60000";
		process.env.DONE_GATE_STOP_DEADLINE_MS = "60000";
		expect(stopBudgetMs()).toBeLessThan(30_000);
		expect(stopDeadlineMs()).toBeLessThan(30_000);
		process.env.DONE_GATE_STOP_BUDGET_MS = "250";
		expect(stopBudgetMs()).toBe(250);
	});
});

describe("done gate lifecycle: what the refusal memory keeps", () => {
	test("the refusal count is reset when a run ends: the next run is refused 8 times again", async () => {
		const fx = fixture({ checks: [] });
		commitGate(fx, gateOf(attempts(fx)));
		const s = session(fx);
		await s.prompt();
		breakIn(fx.root);
		expect(await stops(s, 6)).toEqual(Array<string>(6).fill("block"));
		fixIn(fx.root);
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx).at(-1)).toBe("fixed");
		await s.prompt();
		breakIn(fx.root);
		expect(await stops(s, MAX_REFUSALS + 1)).toEqual([...Array<string>(MAX_REFUSALS).fill("block"), "allowed"]);
		expect(outcomes(fx).at(-1)).toBe("unsatisfied");
	}, 30_000);

	test("a refusal only because a check is still running does not reset the same-failure streak", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "150";
		const fx = fixture({ checks: [] });
		const slow = join(fx.base, "slow");
		const release = join(fx.base, "release");
		commitGate(fx, gateOf(`if [ -f "${slow}" ]; then ${waitForFile(release)}; fi; echo FAIL; exit 1`, 60));
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await stops(s, 2)).toEqual(["block", "block"]);
		writeFileSync(slow, "");
		expect((await s.stop())?.reason).toContain("still running");
		releaseCheck(release);
		expect((await s.stop())?.reason).toContain('check "check" failed');
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["blocked", "blocked", "running", "blocked", "unsatisfied"]);
	}, 30_000);
});

describe("done gate lifecycle: baselines at a tool call and at a run start", () => {
	test("tool_call baselines the cwd repo when no earlier event did", async () => {
		const fx = fixture(gateOf(NO_BROKEN));
		const s = session(fx);
		await s.call("read", { path: join(fx.root, "src/a.ts") });
		breakIn(fx.root);
		expect((await s.stop())?.reason).toContain('check "check" failed');
		expect(outcomes(fx)).toEqual(["blocked"]);
	}, 30_000);

	test("a baseline still pending when a run starts a tool is marked late: the stop does not trust it", async () => {
		process.env.DONE_GATE_HANDLER_DEADLINE_MS = "1000";
		const fx = fixture(gateOf(NO_BROKEN));
		const done = firstStatusSlow(fx, 2.5);
		const s = session(fx);
		await s.prompt();
		await s.call("bash", { command: "ls" });
		await appears(done);
		breakIn(fx.root);
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["error"]);
		expect(rows(fx)[0].error).toContain("late");
	}, 30_000);

	test("a baseline still pending at the run's start, with no tool after it, is not marked late: it is trusted once it finishes", async () => {
		process.env.DONE_GATE_HANDLER_DEADLINE_MS = "1000";
		const fx = fixture(gateOf(NO_BROKEN));
		const done = firstStatusSlow(fx, 2);
		const s = session(fx);
		await s.prompt();
		await appears(done);
		await s.call("read", { path: join(fx.root, "src/a.ts") });
		breakIn(fx.root);
		expect((await s.stop())?.reason).toContain('check "check" failed');
		expect(outcomes(fx)).toEqual(["blocked"]);
	}, 30_000);
});

describe("done gate lifecycle: a check that ignores SIGTERM", () => {
	test("is killed with SIGKILL after its timeout, so the stop reports the timeout instead of waiting for it", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "6000";
		const fx = fixture({ checks: [] });
		const file = pidFile(fx, "stubborn");
		commitGate(fx, gateOf(`trap '' TERM; echo $$ > "${file}"; while :; do sleep 0.1; done`, 1));
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		const refused = await s.stop();
		expect(refused?.reason).toContain("timed out after 1s");
		expect(await dies(pidOf(file))).toBe(true);
	}, 30_000);
});

describe("done gate lifecycle: a mistake blocks only once its class happened twice", () => {
	test("a stop with only a first-time open mistake is allowed and gate.jsonl records no mistakes:unresolved refusal; the repeat is refused and logged", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		await s.tool("mistake", { action: "open", text: "used legacyFetch in src/a.ts" });
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		const findings = (): string[] => rows(fx).flatMap(row => Object.keys(row.findings ?? {}));
		expect(findings()).not.toContain("mistakes:unresolved");
		await s.tool("mistake", { action: "open", text: "used legacyFetch in src/a.ts", repeat: true });
		expect((await s.stop())?.decision).toBe("block");
		expect(findings()).toContain("mistakes:unresolved");
	}, 30_000);
});
