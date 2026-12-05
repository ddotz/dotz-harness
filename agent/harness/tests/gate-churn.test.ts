import { describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { realStages } from "../gate/stages.ts";
import { NOTHING_FOUND, commitGate, fixture, registerWith, rows, session, sibling, stops, useGateFixtures } from "./done-gate-fixture";
import type { Fixture, Session } from "./done-gate-fixture";

useGateFixtures({ noComments: true });

const EXCUSE = "// workaround for the broken parser\n";
const FIXED = "export const a = 2;\n";

async function touchedThenGone(s: Session, fx: Fixture): Promise<string> {
	const gone = sibling(fx, "gone", undefined);
	await s.call("edit", { path: join(gone, "src/a.ts") });
	writeFileSync(join(gone, "src/a.ts"), FIXED);
	rmSync(gone, { recursive: true, force: true });
	return gone;
}

describe("done gate churn: a repo the run touched is deleted before the stop", () => {
	test("the live repo is allowed on its own, with one notice naming the deleted repo and no 'not enforced'", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		await s.editFile("src/a.ts", FIXED);
		const gone = await touchedThenGone(s, fx);
		expect(await s.stop()).toBeUndefined();
		expect(s.notices.filter(notice => notice.includes("not enforced"))).toEqual([]);
		const told = s.notices.filter(notice => notice.includes(gone));
		expect(told).toHaveLength(1);
		expect(told[0]).toContain("no longer exists");
		expect(rows(fx)[0].error).toBeUndefined();
		expect(Object.keys(rows(fx)[0].outcome)).not.toContain(gone);
	}, 30_000);

	test("the live repo is still judged at every stop and the deleted one is told once per run", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		await s.editFile("src/a.ts", `${EXCUSE}${FIXED}`);
		const gone = await touchedThenGone(s, fx);
		const first = await s.stop();
		expect(first?.decision).toBe("block");
		expect(first?.reason).toContain("src/a.ts");
		expect((await s.stop())?.decision).toBe("block");
		expect(s.notices.filter(notice => notice.includes(gone))).toHaveLength(1);
	}, 30_000);
});

describe("done gate churn: an escape stage that fails", () => {
	test("it is not run again on the same changed files at the next stop of the run, and the failure reaches the user once", async () => {
		const fx = fixture({ checks: [] });
		const flag = join(fx.base, "BROKEN");
		writeFileSync(flag, "x\n");
		commitGate(fx, { checks: [{ name: "clean", command: `test ! -e ${flag}`, paths: ["src/**"], timeoutSec: 60 }] });
		let calls = 0;
		const s = session(fx, {
			register: registerWith({
				escape: async () => {
					calls++;
					throw new Error("JavaScript heap out of memory");
				},
			}),
		});
		await s.prompt();
		await s.editFile("src/a.ts", FIXED);
		const beforeFirst = calls;
		expect((await s.stop())?.decision).toBe("block");
		const firstStop = calls - beforeFirst;
		rmSync(flag);
		const beforeSecond = calls;
		expect(await s.stop()).toBeUndefined();
		expect([firstStop, calls - beforeSecond]).toEqual([1, 0]);
		expect(s.notices.filter(notice => notice.includes("escape stage"))).toHaveLength(1);
		expect(rows(fx)[1].error).toContain("escape stage");
	}, 30_000);

	test("a failure is remembered only for the input it failed on: a file changed afterwards is scanned and its excuse refused", async () => {
		const fx = fixture({ checks: [] });
		const flag = join(fx.base, "BROKEN");
		writeFileSync(flag, "x\n");
		commitGate(fx, { checks: [{ name: "clean", command: `test ! -e ${flag}`, paths: ["src/**"], timeoutSec: 60 }] });
		let failing = false;
		const s = session(fx, {
			register: registerWith({
				escape: async input => {
					if (failing) throw new Error("JavaScript heap out of memory");
					return realStages.escape(input);
				},
			}),
		});
		await s.prompt();
		await s.editFile("src/a.ts", FIXED);
		failing = true;
		expect((await s.stop())?.decision).toBe("block");
		failing = false;
		rmSync(flag);
		await s.editFile("src/b.ts", `${EXCUSE}export const b = 1;\n`);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain("src/b.ts");
	}, 30_000);

	test("a stage that timed out once is run again at the next stop, so a file changed after it is still scanned", async () => {
		process.env.DONE_GATE_STAGE_BUDGET_MS = "300";
		try {
			const fx = fixture({ checks: [] });
			const flag = join(fx.base, "BROKEN");
			writeFileSync(flag, "x\n");
			commitGate(fx, { checks: [{ name: "clean", command: `test ! -e ${flag}`, paths: ["src/**"], timeoutSec: 60 }] });
			let hanging = false;
			const s = session(fx, {
				register: registerWith({
					escape: async input => {
						if (hanging) await new Promise(() => {});
						return realStages.escape(input);
					},
				}),
			});
			await s.prompt();
			await s.editFile("src/a.ts", FIXED);
			hanging = true;
			expect((await s.stop())?.decision).toBe("block");
			hanging = false;
			rmSync(flag);
			await s.editFile("src/b.ts", `${EXCUSE}export const b = 1;\n`);
			const refused = await s.stop();
			expect(refused?.decision).toBe("block");
			expect(refused?.reason).toContain("src/b.ts");
			} finally {
			delete process.env.DONE_GATE_STAGE_BUDGET_MS;
		}
	}, 30_000);

	test("a stage that works is run at every stop", async () => {
		const fx = fixture(undefined);
		let calls = 0;
		const s = session(fx, {
			register: registerWith({
				escape: async () => {
					calls++;
					return NOTHING_FOUND;
				},
			}),
		});
		const perStop: number[] = [];
		for (const content of [FIXED, "export const a = 3;\n"]) {
			await s.prompt();
			await s.editFile("src/a.ts", content);
			const before = calls;
			await stops(s, 1);
			perStop.push(calls - before);
		}
		expect(perStop).toEqual([1, 1]);
	}, 30_000);
});

describe("done gate churn: the escape scan is bounded by the size of the change", () => {
	test("files past the byte budget are not scanned and are named in the notice; the ones within it are judged", async () => {
		process.env.DONE_GATE_ESCAPE_MAX_SCAN_BYTES = "100";
		try {
			const fx = fixture(undefined);
			const s = session(fx);
			await s.prompt();
			await s.editFile("src/a.ts", `${EXCUSE}${FIXED}`);
			await s.editFile("src/b.ts", `${EXCUSE}export const b = "${"x".repeat(150)}";\n`);
			const refused = await s.stop();
			expect(refused?.decision).toBe("block");
			expect(refused?.reason).toContain("src/a.ts");
			expect(refused?.reason).not.toContain("src/b.ts:");
			await s.editFile("src/a.ts", FIXED);
			expect(await s.stop()).toBeUndefined();
			const notice = s.notices.find(text => text.includes("not judged"));
			expect(notice).toContain("src/b.ts");
		} finally {
			delete process.env.DONE_GATE_ESCAPE_MAX_SCAN_BYTES;
		}
	}, 30_000);
});

describe("done gate churn: files over the per-file read limit cost no scan budget", () => {
	test("three 11 MiB files that are never read do not push a small file with an excuse out of the scan", async () => {
		const fx = fixture(undefined);
		const s = session(fx);
		await s.prompt();
		for (const name of ["a1", "a2", "a3"]) await s.editFile(`src/${name}.js`, `export const ${name} = "${"x".repeat(11 * 1024 * 1024)}";\n`);
		await s.editFile("src/b.js", `${EXCUSE}${"export const filler = 1;\n".repeat(90_000)}`);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain("src/b.js");
	}, 60_000);
});
