import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import type { Stages } from "../gate/stages.ts";
import { NOTHING_FOUND, NO_RULES, appears, dies, edit, fixture, lintKit, pidFile, pidOf, registerWith, rows, session, useGateFixtures } from "./done-gate-fixture";

useGateFixtures();

interface Watched {
	signals: (AbortSignal | undefined)[];
	started: Promise<void>;
}

function watched(): { escape: Stages["escape"]; rules: Stages["rules"]; seen: Watched } {
	const { promise: started, resolve } = Promise.withResolvers<void>();
	const signals: (AbortSignal | undefined)[] = [];
	const hang = (signal: AbortSignal | undefined) => {
		signals.push(signal);
		resolve();
		const { promise, reject } = Promise.withResolvers<never>();
		signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
		return promise;
	};
	return { escape: input => hang(input.signal), rules: input => hang(input.signal), seen: { signals, started } };
}

describe("done gate: stage work is cancelled when the stop stops waiting", () => {
	test("(item 6) a stage that outlasts its share of the stop budget gets its signal fired, and the stop logs the error", async () => {
		process.env.DONE_GATE_STAGE_BUDGET_MS = "100";
		const fx = fixture(undefined);
		const { escape, seen } = watched();
		const s = session(fx, { register: registerWith({ escape }) });
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(seen.signals).toHaveLength(1);
		expect(seen.signals[0]?.aborted).toBe(true);
		expect(rows(fx)[0].error).toContain("took longer than 0.1 s");
	}, 30_000);

	test("(item 6) the rules stage's signal fires at its budget too, and the escape stage that finished is not blamed", async () => {
		process.env.DONE_GATE_STAGE_BUDGET_MS = "100";
		const fx = fixture(undefined);
		await lintKit(fx.root);
		const { rules, seen } = watched();
		const s = session(fx, { register: registerWith({ escape: async () => NOTHING_FOUND, rules }) });
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(seen.signals).toHaveLength(1);
		expect(seen.signals[0]?.aborted).toBe(true);
		expect(rows(fx)[0].error).toContain("the rules stage");
		expect(rows(fx)[0].error).not.toContain("the escape stage");
	}, 30_000);

	test("(item 6) the host aborting the stop fires the signal of a stage that is still going, and the stop is not logged", async () => {
		const fx = fixture(undefined);
		const { escape, seen } = watched();
		const s = session(fx, { register: registerWith({ escape }) });
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		const host = new AbortController();
		const stopping = s.stop(host.signal);
		await seen.started;
		expect(seen.signals[0]?.aborted).toBe(false);
		host.abort();
		expect(await stopping).toBeUndefined();
		expect(seen.signals[0]?.aborted).toBe(true);
		expect(rows(fx)).toEqual([]);
	}, 30_000);

	test("(item 6) the stop's hard deadline fires the signal of a stage still going, and the stop returns by then", async () => {
		process.env.DONE_GATE_STOP_DEADLINE_MS = "300";
		const fx = fixture(undefined);
		const { escape, seen } = watched();
		const s = session(fx, { register: registerWith({ escape }) });
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		const began = Date.now();
		expect(await s.stop()).toBeUndefined();
		expect(Date.now() - began).toBeLessThan(2000);
		expect(seen.signals[0]?.aborted).toBe(true);
		expect(rows(fx)[0].error).toContain("0.3 s");
	}, 30_000);

	test("(item 6) a process a stage spawned is gone once the stop has returned", async () => {
		process.env.DONE_GATE_STAGE_BUDGET_MS = "100";
		const fx = fixture(undefined);
		const spawned = pidFile(fx, "stage-child");
		const spawning: Stages["escape"] = input => {
			const child = Bun.spawn(["sleep", "600"]);
			writeFileSync(spawned, String(child.pid));
			const { promise, reject } = Promise.withResolvers<never>();
			input.signal?.addEventListener(
				"abort",
				() => {
					child.kill("SIGKILL");
					reject(new Error("cancelled"));
				},
				{ once: true },
			);
			return promise;
		};
		const s = session(fx, { register: registerWith({ escape: spawning }) });
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		await appears(spawned);
		expect(await dies(pidOf(spawned))).toBe(true);
	}, 30_000);

	test("(item 6) every stage signal has fired when the stop returns, whichever way it ended", async () => {
		const fx = fixture(undefined);
		await lintKit(fx.root);
		const signals: (AbortSignal | undefined)[] = [];
		const s = session(fx, {
			register: registerWith({
				escape: async input => (signals.push(input.signal), NOTHING_FOUND),
				rules: async input => (signals.push(input.signal), NO_RULES),
			}),
		});
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(signals).toHaveLength(2);
		expect(signals.every(signal => signal?.aborted === true)).toBe(true);
	}, 30_000);
});
