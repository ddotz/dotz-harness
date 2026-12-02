import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readPassed } from "../gate/log.ts";
import { appears, commitGate, dies, edit, eventually, fixture, say, session, useGateFixtures, waitForFile, waitForSilence } from "./done-gate-fixture";
import type { Fixture, Session } from "./done-gate-fixture";

useGateFixtures();

const PROMPT = "Please fix the constant in src/a.ts";
const REPORT = "I changed the constant in src/a.ts and ran the checks; nothing is left for you to do.";
const FIXED = "export const a = 2;\n";
const holdUntil = waitForFile;
const failing = (hold: string) => `${holdUntil(hold)}; echo "parser: 3 tests failed"; exit 1`;

async function work(s: Session, fx: Fixture, file = "src/a.ts", content = FIXED, reply = REPORT): Promise<void> {
	await s.call("edit", { path: join(fx.root, file) });
	edit(fx, file, content);
	await say(s, reply);
}

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

describe("done gate async checks: races around a deferred check", () => {
	test("a stop refused for something else and the next prompt leave the deferred check running, and that run's stop collects its failure", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "200";
		const fx = fixture({ checks: [] });
		const hold = join(fx.base, "hold");
		const pid = join(fx.base, "pid");
		commitGate(fx, { checks: [{ name: "slow", command: `echo $$ > "${pid}"; ${failing(hold)}`, paths: ["src/**"] }] });
		const s = session(fx, { hasUI: true });
		const korean = "src/a.ts 의 상수를 고쳐 주세요";
		await s.prompt(korean);
		await work(s, fx, "src/a.ts", FIXED, "상수를 2로 고쳤고 검사를 돌렸습니다. 남은 일은 없습니다.");
		expect(await s.stop()).toBeUndefined();
		await appears(pid);
		await s.prompt(korean);
		await work(s, fx, "src/a.ts", FIXED, "I changed the constant and ran the tests.");
		expect((await s.stop())?.decision).toBe("block");
		await s.agentEnd();
		await s.prompt(korean);
		const checkPid = Number(readFileSync(pid, "utf8").trim());
		expect(alive(checkPid)).toBe(true);
		writeFileSync(hold, "");
		expect(await dies(checkPid)).toBe(true);
		await work(s, fx, "src/a.ts", FIXED, "상수를 2로 고쳤습니다.");
		const collected = await s.stop();
		expect(collected?.decision).toBe("block");
		expect(collected?.reason).toContain("parser: 3 tests failed");
		expect(s.registered.sent).toEqual([]);
	}, 30_000);

	test("switching to a new session that has no file cancels the deferred check of the session left, with nothing delivered", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "200";
		const fx = fixture({ checks: [] });
		const hold = join(fx.base, "hold");
		commitGate(fx, { checks: [{ name: "slow", command: failing(hold), paths: ["src/**"] }] });
		const s = session(fx, { hasUI: true, id: "old" });
		await s.prompt(PROMPT);
		await work(s, fx);
		expect(await s.stop()).toBeUndefined();
		await s.alongside("new").switchSession(undefined, "new");
		writeFileSync(hold, "");
		await waitForSilence(500);
		expect(s.registered.sent).toEqual([]);
	}, 30_000);

	test("a pass the watcher records while a stop judges another check is kept when that stop records its own", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "200";
		const fx = fixture({ checks: [] });
		const holdA = join(fx.base, "holdA");
		commitGate(fx, {
			checks: [
				{ name: "A", command: holdUntil(holdA), paths: ["src/**"] },
				{ name: "B", command: `touch "${holdA}"; sleep 0.5`, paths: ["docs/**"] },
			],
		});
		const s = session(fx, { hasUI: true });
		await s.prompt(PROMPT);
		await work(s, fx);
		expect(await s.stop()).toBeUndefined();
		await s.prompt(PROMPT);
		await work(s, fx, "docs/b.md", "# changed\n");
		process.env.DONE_GATE_STOP_BUDGET_MS = "10000";
		expect(await s.stop()).toBeUndefined();
		await eventually(() => Object.keys(readPassed(fx.root)).length === 2);
		expect(Object.keys(readPassed(fx.root)).sort()).toEqual(["A", "B"]);
	}, 30_000);
});
