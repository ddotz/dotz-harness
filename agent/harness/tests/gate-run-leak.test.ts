import { describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startRun, waitFor } from "../gate/runs.ts";
import { commitGate, edit, fixture, session, teardownGateFixtures, useGateFixtures, waitForFile } from "./done-gate-fixture";

useGateFixtures();

const withBase = (base: string): string[] =>
	execFileSync("ps", ["-axo", "pid,command"], { encoding: "utf8" })
		.split("\n")
		.filter(line => line.includes(base));

async function gone(base: string, withinMs = 2000): Promise<boolean> {
	const end = Date.now() + withinMs;
	while (Date.now() < end) {
		if (withBase(base).length === 0) return true;
		await Bun.sleep(50);
	}
	return withBase(base).length === 0;
}

describe("done gate: no check outlives its test", () => {
	test("the fixture teardown kills a check that is still waiting", async () => {
		process.env.DONE_GATE_STOP_BUDGET_MS = "300";
		const fx = fixture({ checks: [] });
		const release = join(fx.base, "release");
		commitGate(fx, { checks: [{ name: "slow", command: `while [ ! -f "${release}" ]; do sleep 0.05; done`, paths: ["src/**"], timeoutSec: 60 }] });
		const s = session(fx);
		await s.prompt();
		edit(fx, "src/a.ts", "export const a = 2;\n");
		expect((await s.stop())?.reason).toContain("still running");
		expect(withBase(fx.base).length).toBeGreaterThan(0);
		const killed = Date.now();
		teardownGateFixtures();
		expect(await gone(fx.base)).toBe(true);
		expect(Date.now() - killed).toBeLessThan(3000);
	}, 30_000);

	test("the wait loop ends by itself once its directory is removed", async () => {
		const dir = mkdtempSync(join(tmpdir(), "done-gate-leak-"));
		try {
			const run = startRun(tmpdir(), waitForFile(join(dir, "release")), 60);
			await Bun.sleep(200);
			expect(run.settled).toBeUndefined();
			rmSync(dir, { recursive: true, force: true });
			const result = await waitFor(run, 2000);
			expect(result?.code).toBe(0);
			expect(await gone(dir)).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("a SIGTERM to a process under the fixture's signal handler leaves no run behind", async () => {
		const base = mkdtempSync(join(tmpdir(), "done-gate-leak-"));
		const script = [
			`import { exitOnSignals } from ${JSON.stringify(resolve(import.meta.dir, "done-gate-fixture.ts"))};`,
			`import { startRun } from ${JSON.stringify(resolve(import.meta.dir, "../gate/runs.ts"))};`,
			"exitOnSignals();",
			`startRun(${JSON.stringify(tmpdir())}, ${JSON.stringify(`while [ ! -f "${join(base, "release")}" ]; do sleep 0.05; done`)}, 60);`,
			'console.log("ready");',
			"setInterval(() => undefined, 1000);",
		].join("\n");
		const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "inherit"] });
		const exited = new Promise<number | null>(done => child.on("exit", code => done(code)));
		try {
			await new Promise<void>((ready, fail) => {
				child.stdout.on("data", chunk => String(chunk).includes("ready") && ready());
				child.on("exit", () => fail(new Error("the child exited before it was ready")));
			});
			expect(withBase(base).length).toBeGreaterThan(0);
			child.kill("SIGTERM");
			expect(await exited).toBe(143);
			expect(await gone(base)).toBe(true);
		} finally {
			child.kill("SIGKILL");
			for (const line of withBase(base)) {
				try {
					process.kill(Number(line.trim().split(/\s+/)[0]), "SIGKILL");
				} catch {
					continue;
				}
			}
			rmSync(base, { recursive: true, force: true });
		}
	}, 30_000);
});
