import { describe, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pendingLater } from "../gate/later.ts";
import { appears, commitGate, countCommand, dies, edit, fixture, runs, say, session, useGateFixtures, waitForFile, waitForSilence } from "./done-gate-fixture";
import type { Fixture, Session } from "./done-gate-fixture";

useGateFixtures();

const PROMPT = "Please fix the constant in src/a.ts";
const REPORT = "I changed the constant in src/a.ts and ran the checks; nothing is left for you to do.";
const FIXED = "export const a = 2;\n";
const holdUntil = waitForFile;

interface Deferred {
	fx: Fixture;
	s: Session;
	hold: string;
	pid(): number;
}

async function work(s: Session, fx: Fixture): Promise<void> {
	await s.call("edit", { path: join(fx.root, "src/a.ts") });
	edit(fx, "src/a.ts", FIXED);
	await say(s, REPORT);
}

async function deferredRun(): Promise<Deferred> {
	process.env.DONE_GATE_STOP_BUDGET_MS = "200";
	const fx = fixture({ checks: [] });
	const hold = join(fx.base, "hold");
	const pid = join(fx.base, "pid");
	commitGate(fx, { checks: [{ name: "slow", command: `echo $$ > "${pid}"; ${holdUntil(hold)}; echo "parser: 3 tests failed"; exit 1`, paths: ["src/**"] }] });
	const s = session(fx, { hasUI: true });
	await s.prompt(PROMPT);
	await work(s, fx);
	expect(await s.stop()).toBeUndefined();
	await appears(pid);
	return { fx, s, hold, pid: () => Number(readFileSync(pid, "utf8").trim()) };
}

describe("done gate async checks: results held while a run goes", () => {
	test("a deferred check counts as pending work of the process until its result is reported", async () => {
		const before = pendingLater();
		const { s, hold, pid } = await deferredRun();
		expect(pendingLater()).toBe(before + 1);
		writeFileSync(hold, "");
		expect(await dies(pid())).toBe(true);
		await waitForSilence(1000);
		expect(s.registered.sent).toHaveLength(1);
		expect(pendingLater()).toBe(before);
	}, 60_000);

	test("a deferred check whose result cannot be handled stops counting as pending work", async () => {
		const before = pendingLater();
		const { fx, s, hold, pid } = await deferredRun();
		rmSync(fx.root, { recursive: true, force: true });
		writeFileSync(hold, "");
		expect(await dies(pid())).toBe(true);
		await waitForSilence(1000);
		expect(s.notices.some(note => note.includes("could not be handled"))).toBe(true);
		expect(pendingLater()).toBe(before);
	}, 60_000);

	test("a run and its stop judgment count as pending gate work until the stop is allowed", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "10000";
		const before = pendingLater();
		const fx = fixture({ checks: [] });
		const hold = join(fx.base, "hold");
		const started = join(fx.base, "started");
		commitGate(fx, { checks: [{ name: "slow", command: `touch "${started}"; ${holdUntil(hold)}`, paths: ["src/**"] }] });
		const s = session(fx, { hasUI: true });
		await s.prompt(PROMPT);
		expect(pendingLater()).toBe(before + 1);
		await work(s, fx);
		const stopping = s.stop();
		await appears(started);
		expect(pendingLater()).toBeGreaterThan(before);
		writeFileSync(hold, "");
		expect(await stopping).toBeUndefined();
		expect(pendingLater()).toBe(before);
	}, 60_000);

	test("a run that ends without a stop (aborted) releases a failure that lands afterwards", async () => {
		const { s, hold, pid } = await deferredRun();
		await s.prompt("What does src/a.ts export?");
		await s.agentEnd();
		writeFileSync(hold, "");
		expect(await dies(pid())).toBe(true);
		await waitForSilence(1000);
		expect(s.registered.sent).toHaveLength(1);
	}, 60_000);

	test("a failure held during a run whose stop is aborted is delivered when that run ends", async () => {
		const { s, hold, pid } = await deferredRun();
		await s.prompt("What does src/a.ts export?");
		writeFileSync(hold, "");
		expect(await dies(pid())).toBe(true);
		const aborted = new AbortController();
		aborted.abort();
		await s.stop(aborted.signal);
		await s.agentEnd();
		await waitForSilence(1000);
		expect(s.registered.sent).toHaveLength(1);
	}, 60_000);

	test("a /gate-ok stop does not drop a failure held for it; the failure is delivered after the stop", async () => {
		const { fx, s, hold, pid } = await deferredRun();
		await s.prompt(PROMPT);
		writeFileSync(hold, "");
		expect(await dies(pid())).toBe(true);
		await work(s, fx);
		await s.command("gate-ok", "checked by hand");
		expect(await s.stop()).toBeUndefined();
		await waitForSilence(1000);
		expect(s.registered.sent).toHaveLength(1);
	}, 60_000);

	test("a /gate-ok stop in a session without a UI starts no check", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "2000";
		const fx = fixture({ checks: [] });
		commitGate(fx, { checks: [{ name: "count", command: countCommand(fx), paths: ["src/**"] }] });
		const s = session(fx, { hasUI: false });
		await s.prompt(PROMPT);
		await work(s, fx);
		await s.command("gate-ok", "checked by hand");
		expect(await s.stop()).toBeUndefined();
		await waitForSilence(1000);
		expect(runs(fx)).toBe(0);
	}, 60_000);
});
