import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Check } from "../gate/gate-file.ts";
import { NOTHING_FOUND, commitGate, countCommand, edit, fixture, outcomes, pidFile, registerWith, runs, say, session, sibling, useGateFixtures, waitForFile, waitForSilence } from "./done-gate-fixture";
import type { Fixture, Session } from "./done-gate-fixture";

useGateFixtures();

const PROMPT = "Please fix the constant in src/a.ts";
const REPORT = "I changed the constant in src/a.ts and ran the checks; nothing is left for you to do.";
const FIXED = "export const a = 2;\n";
const holdUntil = waitForFile;
const check = (name: string, command: string, paths = ["src/**"]): Check => ({ name, command, paths, timeoutSec: 300 });

async function work(s: Session, fx: Fixture, content: string): Promise<void> {
	await s.call("edit", { path: join(fx.root, "src/a.ts") });
	edit(fx, "src/a.ts", content);
	await say(s, REPORT);
}

describe("done gate async checks: results that land around a stop", () => {
	test("a deferred check that ends while the next stop runs is reported once after that stop lets the session finish", async () => {
		const fx = fixture({ checks: [] });
		const hold = join(fx.base, "hold");
		const armed = { on: false };
		process.env.DONE_GATE_STOP_BUDGET_MS = "200";
		commitGate(fx, { checks: [check("slow", `${countCommand(fx)}; ${holdUntil(hold)}; sleep 0.6; echo "parser: 3 tests failed"; exit 1`)] });
		const s = session(fx, {
			hasUI: true,
			register: registerWith({
				escape: async () => {
					if (armed.on) {
						writeFileSync(hold, "");
						await Bun.sleep(1500);
					}
					return NOTHING_FOUND;
				},
			}),
		});
		await s.prompt(PROMPT);
		await work(s, fx, FIXED);
		expect(await s.stop()).toBeUndefined();
		await s.prompt(PROMPT);
		await work(s, fx, FIXED);
		armed.on = true;
		expect(await s.stop()).toBeUndefined();
		await waitForSilence(1500);
		expect(s.registered.sent).toHaveLength(1);
		expect(runs(fx)).toBe(1);
	}, 30_000);

	test("a deferred check's failure for a tree fixed since is not delivered, and the next stop judges the fixed tree", async () => {
		const fx = fixture({ checks: [] });
		const hold = join(fx.base, "hold");
		const first = pidFile(fx, "first");
		process.env.DONE_GATE_STOP_BUDGET_MS = "200";
		commitGate(fx, { checks: [check("slow", `[ -f "${first}" ] || echo $$ > "${first}"; case "$(cat src/a.ts)" in *3*) exit 0;; esac; ${holdUntil(hold)}; exit 1`)] });
		const s = session(fx, { hasUI: true });
		await s.prompt(PROMPT);
		await work(s, fx, FIXED);
		expect(await s.stop()).toBeUndefined();
		await s.prompt(PROMPT);
		await work(s, fx, "export const a = 3;\n");
		writeFileSync(hold, "");
		await waitForSilence(500);
		process.env.DONE_GATE_STOP_BUDGET_MS = "10000";
		expect(await s.stop()).toBeUndefined();
		await waitForSilence();
		expect(s.registered.sent).toEqual([]);
	}, 30_000);

	test("a deferred check that fails while the next run is going is that run's refusal, with no second process and no message", async () => {
		const fx = fixture({ checks: [] });
		const hold = join(fx.base, "hold");
		process.env.DONE_GATE_STOP_BUDGET_MS = "200";
		commitGate(fx, { checks: [check("slow", `${countCommand(fx)}; ${holdUntil(hold)}; echo "parser: 3 tests failed"; exit 1`)] });
		const s = session(fx, { hasUI: true });
		await s.prompt(PROMPT);
		await work(s, fx, FIXED);
		expect(await s.stop()).toBeUndefined();
		await s.prompt(PROMPT);
		await work(s, fx, FIXED);
		writeFileSync(hold, "");
		await waitForSilence(300);
		process.env.DONE_GATE_STOP_BUDGET_MS = "10000";
		const refused = await s.stop();
		expect(refused?.reason).toContain('check "slow" failed');
		expect(s.registered.sent).toEqual([]);
		expect(runs(fx)).toBe(1);
	}, 30_000);

	test("a failing check is refused whether it comes before or after a slow one", async () => {
		for (const order of [["slow", "bad"], ["bad", "slow"]]) {
			const fx = fixture({ checks: [] });
			const hold = join(fx.base, "hold");
			process.env.DONE_GATE_STOP_BUDGET_MS = "200";
			const byName: Record<string, Check> = { slow: check("slow", holdUntil(hold)), bad: check("bad", "echo boom; exit 1") };
			commitGate(fx, { checks: order.map(name => byName[name]) });
			const s = session(fx, { hasUI: true });
			await s.prompt(PROMPT);
			await work(s, fx, FIXED);
			expect((await s.stop())?.decision).toBe("block");
			writeFileSync(hold, "");
		}
	}, 30_000);

	test("a failing check in a second repo is refused while the first repo's check still runs", async () => {
		const fx = fixture({ checks: [] });
		const hold = join(fx.base, "hold");
		process.env.DONE_GATE_STOP_BUDGET_MS = "200";
		commitGate(fx, { checks: [check("slow", holdUntil(hold))] });
		const other = sibling(fx, "other", { checks: [{ name: "other", command: "exit 1", paths: ["src/**"] }] });
		const s = session(fx, { hasUI: true });
		await s.prompt(PROMPT);
		await work(s, fx, FIXED);
		await s.call("edit", { path: join(other, "src/a.ts") });
		writeFileSync(join(other, "src/a.ts"), FIXED);
		await say(s, REPORT);
		expect((await s.stop())?.decision).toBe("block");
		expect(outcomes(fx)).not.toContain("deferred");
		writeFileSync(hold, "");
	}, 30_000);
});
