import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLOSING } from "../gate/decision.ts";
import { readPassed } from "../gate/log.ts";
import { appears, commitGate, countCommand, dies, edit, eventually, fixture, otherNotices, outcomes, pidFile, pidOf, refusedFor, releaseCheck, rows, runs, say, session, sessionFileOf, useGateFixtures, waitForFile, waitForSilence } from "./done-gate-fixture";
import type { Fixture, Session } from "./done-gate-fixture";

useGateFixtures({ noComments: true });

const PROMPT = "Please fix the constant in src/a.ts";
const REPORT = "I changed the constant in src/a.ts and ran the checks; nothing is left for you to do.";
const KOREAN_PROMPT = "src/a.ts 의 상수를 고쳐 주세요";
const KOREAN_REPORT = "상수를 2로 고쳤고 check 검사도 통과했습니다. 남은 일은 없습니다.";
const EXCUSE = "// workaround for the broken parser\n";
const FIXED = "export const a = 2;\n";

interface Check {
	name: string;
	command: string;
	paths: string[];
	timeoutSec?: number;
}

const check = (name: string, command: string, timeoutSec?: number): Check => ({ name, command, paths: ["src/**"], ...(timeoutSec === undefined ? {} : { timeoutSec }) });
const holdUntil = waitForFile;
const release = (file: string) => writeFileSync(file, "");
const stillRunning = (fx: Fixture, name: string) => `done-gate: check "${name}" is still running in ${fx.root}; its result will follow.`;
const passedIn = (fx: Fixture, name: string) => `done-gate: check "${name}" passed in ${fx.root}.`;

async function work(s: Session, fx: Fixture, content: string, reply = REPORT): Promise<void> {
	await s.call("edit", { path: join(fx.root, "src/a.ts") });
	edit(fx, "src/a.ts", content);
	await say(s, reply);
}

async function firstRun(fx: Fixture, checks: Check[], options: { hasUI: boolean; prompt?: string; content?: string; reply?: string }): Promise<Session> {
	process.env.DONE_GATE_STOP_BUDGET_MS = "200";
	commitGate(fx, { checks });
	const s = session(fx, { hasUI: options.hasUI });
	await s.prompt(options.prompt ?? PROMPT);
	await work(s, fx, options.content ?? FIXED, options.reply);
	return s;
}

async function nextRun(s: Session, fx: Fixture, content: string): Promise<void> {
	await s.prompt(PROMPT);
	await work(s, fx, content);
}

describe("done gate async checks: an interactive session is not held for a running check", () => {
	test("a done reply with a check still running is allowed on the first stop; the pass arrives as one notice, with no message, and is remembered", async () => {
		const fx = fixture({ checks: [] });
		const hold = join(fx.base, "hold");
		const command = `${countCommand(fx)}; ${holdUntil(hold)}`;
		const s = await firstRun(fx, [check("slow", command)], { hasUI: true });
		expect(await s.stop()).toBeUndefined();
		expect(s.notices).toEqual([stillRunning(fx, "slow")]);
		expect(outcomes(fx)).toEqual(["deferred"]);
		expect(rows(fx)).toHaveLength(1);
		expect(rows(fx)[0].deferred).toEqual(["slow"]);
		expect(rows(fx)[0].findings).toBeUndefined();
		release(hold);
		await eventually(() => s.notices.length === 2);
		expect(s.notices[1]).toBe(passedIn(fx, "slow"));
		expect(s.registered.sent).toEqual([]);
		expect(readPassed(fx.root).slow?.command).toBe(command);
		await nextRun(s, fx, FIXED);
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["deferred", "pass"]);
		expect(runs(fx)).toBe(1);
	}, 30_000);

	test("a check that fails after the stop starts exactly one turn naming the check and its output; the fixed run then passes without another message", async () => {
		const fx = fixture({ checks: [] });
		const hold = join(fx.base, "hold");
		const command = `case "$(cat src/a.ts)" in *3*) exit 0;; esac; ${holdUntil(hold)}; echo "parser: 3 tests failed"; exit 1`;
		const s = await firstRun(fx, [check("slow", command)], { hasUI: true });
		expect(await s.stop()).toBeUndefined();
		release(hold);
		await eventually(() => s.registered.sent.length > 0);
		expect(s.registered.sent).toHaveLength(1);
		const [{ message, options }] = s.registered.sent;
		expect(options).toEqual({ deliverAs: "aside", triggerTurn: true });
		expect(message.customType).toBe("done-gate");
		expect(message.display).toBe(true);
		expect(message.content).toStartWith(`done-gate: check "slow" failed in ${fx.root} (exit status 1).`);
		expect(message.content).toContain("parser: 3 tests failed");
		expect(message.content).toEndWith(CLOSING);
		expect(s.notices).toEqual([stillRunning(fx, "slow")]);
		await s.prompt(message.content);
		await work(s, fx, "export const a = 3;\n");
		releaseCheck(hold);
		expect(await s.stop()).toBeUndefined();
		expect(s.registered.sent).toHaveLength(1);
		expect(s.notices).toEqual([stillRunning(fx, "slow")]);
		expect(outcomes(fx)).toEqual(["deferred", "pass"]);
	}, 30_000);

	test("a check that times out or is killed after the stop is delivered as a failure too", async () => {
		const timedOut = fixture({ checks: [] });
		const slept = await firstRun(timedOut, [check("slow", "sleep 30", 0.5)], { hasUI: true });
		expect(await slept.stop()).toBeUndefined();
		await eventually(() => slept.registered.sent.length > 0);
		expect(slept.registered.sent[0].message.content).toContain('check "slow" failed');
		expect(slept.registered.sent[0].message.content).toContain("timed out after 0.5s");
		const killed = fixture({ checks: [] });
		const hold = join(killed.base, "hold");
		const shot = await firstRun(killed, [check("slow", `${holdUntil(hold)}; kill -9 $$`)], { hasUI: true });
		expect(await shot.stop()).toBeUndefined();
		release(hold);
		await eventually(() => shot.registered.sent.length > 0);
		expect(shot.registered.sent[0].message.content).toContain("killed by SIGKILL");
		expect(shot.registered.sent).toHaveLength(1);
	}, 30_000);

	test("a running check next to a refusal for something else still refuses the stop; once that is fixed the stop is allowed and the check goes on", async () => {
		const fx = fixture({ checks: [] });
		const hold = join(fx.base, "hold");
		const s = await firstRun(fx, [check("slow", holdUntil(hold))], { hasUI: true, content: `${EXCUSE}${FIXED}` });
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		refusedFor(refused?.reason, "escape:comment", fx);
		expect(refused?.reason).toContain('check "slow" is still running');
		expect(otherNotices(s)).toEqual([]);
		await s.resume(refused?.reason ?? "");
		await work(s, fx, FIXED);
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["blocked", "deferred"]);
		expect(otherNotices(s)).toEqual([stillRunning(fx, "slow")]);
		release(hold);
		await eventually(() => otherNotices(s).length === 2);
		expect(otherNotices(s)[1]).toBe(passedIn(fx, "slow"));
		expect(s.registered.sent).toEqual([]);
	}, 30_000);

	test("a reply in the wrong language is refused before the check is left running, and the rewritten one is allowed", async () => {
		const fx = fixture({ checks: [] });
		const hold = join(fx.base, "hold");
		const s = await firstRun(fx, [check("slow", holdUntil(hold))], { hasUI: true, prompt: KOREAN_PROMPT, reply: "I changed the constant and ran the tests." });
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain("the user writes in Korean");
		await s.resume(refused?.reason ?? "");
		await say(s, KOREAN_REPORT);
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["blocked", "deferred"]);
		expect(otherNotices(s)).toEqual([stillRunning(fx, "slow")]);
	}, 30_000);

	test("every check that applies is started in the one stop, and each one's result arrives on its own", async () => {
		const fx = fixture({ checks: [] });
		const first = join(fx.base, "first");
		const second = join(fx.base, "second");
		const s = await firstRun(fx, [check("slow", holdUntil(first)), check("later", `${countCommand(fx)}; ${holdUntil(second)}`)], { hasUI: true });
		expect(await s.stop()).toBeUndefined();
		expect(s.notices).toEqual([stillRunning(fx, "slow"), stillRunning(fx, "later")]);
		expect(rows(fx)[0].deferred).toEqual(["slow", "later"]);
		await eventually(() => runs(fx) === 1);
		release(second);
		await eventually(() => s.notices.length === 3);
		expect(s.notices[2]).toBe(passedIn(fx, "later"));
		release(first);
		await eventually(() => s.notices.length === 4);
		expect(s.notices[3]).toBe(passedIn(fx, "slow"));
		expect(s.registered.sent).toEqual([]);
	}, 30_000);
});

describe("done gate async checks: a later stop leaves the deferred check to its watcher", () => {
	test("a new run that stops while the deferred check still runs is let through again on the same process; its failure arrives once", async () => {
		const fx = fixture({ checks: [] });
		const hold = join(fx.base, "hold");
		const command = `${countCommand(fx)}; ${holdUntil(hold)}; echo "parser: 3 tests failed"; exit 1`;
		const s = await firstRun(fx, [check("slow", command)], { hasUI: true });
		expect(await s.stop()).toBeUndefined();
		await nextRun(s, fx, FIXED);
		expect(await s.stop()).toBeUndefined();
		expect(outcomes(fx)).toEqual(["deferred", "deferred"]);
		releaseCheck(hold);
		await eventually(() => s.registered.sent.length > 0);
		await waitForSilence();
		expect(s.registered.sent).toHaveLength(1);
		expect(s.registered.sent[0].message.content).toContain('check "slow" failed');
		expect(s.registered.sent[0].message.content).toContain("parser: 3 tests failed");
		expect(runs(fx)).toBe(1);
	}, 30_000);

	test("a new run that stops while the deferred check still runs gets one pass notice when it passes, and no message", async () => {
		const fx = fixture({ checks: [] });
		const hold = join(fx.base, "hold");
		const s = await firstRun(fx, [check("slow", `${countCommand(fx)}; ${holdUntil(hold)}`)], { hasUI: true });
		expect(await s.stop()).toBeUndefined();
		await nextRun(s, fx, FIXED);
		expect(await s.stop()).toBeUndefined();
		releaseCheck(hold);
		await eventually(() => s.notices.includes(passedIn(fx, "slow")));
		await waitForSilence();
		expect(s.notices.filter(notice => notice === passedIn(fx, "slow"))).toHaveLength(1);
		expect(s.registered.sent).toEqual([]);
		expect(runs(fx)).toBe(1);
	}, 30_000);

	test("an edit under the check's paths in the new run replaces the deferred check with a fresh one; the old one is stopped and its result is not delivered", async () => {
		const fx = fixture({ checks: [] });
		const hold = join(fx.base, "hold");
		const first = pidFile(fx, "first");
		const command = `[ -f "${first}" ] || echo $$ > "${first}"; case "$(cat src/a.ts)" in *3*) exit 0;; esac; ${holdUntil(hold)}; exit 1`;
		const s = await firstRun(fx, [check("slow", command)], { hasUI: true });
		expect(await s.stop()).toBeUndefined();
		await appears(first);
		await nextRun(s, fx, "export const a = 3;\n");
		releaseCheck(hold);
		expect(await s.stop()).toBeUndefined();
		expect(await dies(pidOf(first))).toBe(true);
		await waitForSilence();
		expect(s.registered.sent).toEqual([]);
		expect(s.notices).toEqual([stillRunning(fx, "slow")]);
		expect(outcomes(fx)).toEqual(["deferred", "pass"]);
	}, 30_000);

	test("a check that ends while the next run is going is left to that run's stop, which runs it again for the tree edited since", async () => {
		const fx = fixture({ checks: [] });
		const hold = join(fx.base, "hold");
		const command = `${countCommand(fx)}; ${holdUntil(hold)}`;
		const s = await firstRun(fx, [check("slow", command)], { hasUI: true });
		expect(await s.stop()).toBeUndefined();
		await nextRun(s, fx, "export const a = 5;\n");
		release(hold);
		await waitForSilence();
		expect(s.notices).toEqual([stillRunning(fx, "slow")]);
		expect(readPassed(fx.root).slow).toBeUndefined();
		releaseCheck(hold);
		expect(await s.stop()).toBeUndefined();
		expect(runs(fx)).toBe(2);
		expect(outcomes(fx)).toEqual(["deferred", "pass"]);
		expect(s.registered.sent).toEqual([]);
	}, 30_000);
});

describe("done gate async checks: print mode and leaving the session", () => {
	test("without a UI the stop is still refused while the check runs, the report is asked for once the check is in, and nothing is delivered later", async () => {
		const fx = fixture({ checks: [] });
		const hold = join(fx.base, "hold");
		const s = await firstRun(fx, [check("slow", holdUntil(hold))], { hasUI: false });
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain('check "slow" is still running');
		expect(refused?.reason).toContain("End this turn with one short line, not a report");
		expect(outcomes(fx)).toEqual(["running"]);
		expect(s.notices).toEqual([`done-gate: waiting for check "slow" to finish; this session goes on by itself and ends with the final report once the check is in.`]);
		await s.resume(refused?.reason ?? "");
		await say(s, "The check is still running, so I am stopping again to collect its result.");
		releaseCheck(hold);
		const asked = await s.stop();
		expect(asked?.decision).toBe("block");
		expect(asked?.reason).toContain("Write the final report now in English");
		await s.resume(asked?.reason ?? "");
		await say(s, REPORT);
		expect(await s.stop()).toBeUndefined();
		expect(s.registered.sent).toEqual([]);
		expect(rows(fx).every(row => row.deferred === undefined)).toBe(true);
	}, 30_000);

	test("without a UI every check that applies is started in the one stop that waits", async () => {
		const fx = fixture({ checks: [] });
		const first = join(fx.base, "first");
		const second = join(fx.base, "second");
		const s = await firstRun(fx, [check("slow", holdUntil(first)), check("later", `${countCommand(fx)}; ${holdUntil(second)}`)], { hasUI: false });
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain('check "slow" is still running');
		expect(refused?.reason).toContain('check "later" is still running');
		await eventually(() => runs(fx) === 1);
	}, 30_000);

	for (const [name, leave] of [
		["a shutdown", (s: Session) => s.shutdown()],
		["a /new or switch", (s: Session) => s.switchSession(sessionFileOf("s1"))],
	] as const) {
		test(`${name} stops the check the session left running, and nothing is delivered`, async () => {
			const fx = fixture({ checks: [] });
			const hold = join(fx.base, "hold");
			const pid = pidFile(fx, "pid");
			const s = await firstRun(fx, [check("slow", `echo $$ > "${pid}"; ${holdUntil(hold)}; exit 1`)], { hasUI: true });
			expect(await s.stop()).toBeUndefined();
			await appears(pid);
			await leave(s);
			expect(await dies(pidOf(pid))).toBe(true);
			await waitForSilence();
			expect(s.registered.sent).toEqual([]);
			expect(s.notices).toEqual([stillRunning(fx, "slow")]);
		}, 30_000);
	}
});

describe("done gate async checks: the report after a refusal for work", () => {
	for (const hasUI of [false, true]) {
		test(`${hasUI ? "an interactive" : "a print"} run refused for a failing check is allowed on the next stop when its reply after the fix is a full report`, async () => {
			const fx = fixture({ checks: [] });
			commitGate(fx, { checks: [check("tests", "grep -q 'a = 2' src/a.ts")] });
			const s = session(fx, { hasUI });
			await s.prompt("Change src/a.ts so a is 2 and tell me when it is done, thanks.");
			await work(s, fx, "export const a = 3;\n", "Done, a is 3.");
			const refused = await s.stop();
			expect(refused?.decision).toBe("block");
			expect(refused?.reason).toContain('check "tests" failed');
			expect(refused?.reason).toEndWith(CLOSING);
			expect(CLOSING).toContain("final report");
			await s.resume(refused?.reason ?? "");
			await work(s, fx, FIXED, "Done: src/a.ts now sets a to 2. The tests check passed. Nothing for you to do.");
			expect(await s.stop()).toBeUndefined();
			expect(outcomes(fx)).toEqual(["blocked", "fixed"]);
			expect(rows(fx)[1].findings).toBeUndefined();
			expect(otherNotices(s)).toEqual([]);
		}, 30_000);
	}
});
