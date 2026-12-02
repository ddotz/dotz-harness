import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_LOG_BYTES, appendRow, gateLogFile } from "../gate/log.ts";
import type { GateRow } from "../gate/log.ts";
import { LOG_CHUNK_BYTES, readRows } from "../gate-stats";
import { startRun } from "../gate/runs.ts";
import { isRecord } from "../gate/util.ts";
import { commitGate, edit, fixture, put, rows, session, touch, useGateFixtures } from "./done-gate-fixture";
import type { Fixture } from "./done-gate-fixture";

useGateFixtures();

const FILES = { "src/a.ts": "export const a = 1;\n", "docs/b.md": "# b\n", ".omp/verify/features.json": JSON.stringify([{ id: "docs", paths: ["docs/**"], proof: "log" }]) };
const EVIDENCE = { evidence: [{ name: "docs", paths: ["**/*.md"], dir: ".omp/verify/runs" }] };

describe("done gate logs: evidence must be non-empty", () => {
	test("(item 8) an empty file is no evidence: the stop is still refused and says a manifest is missing", async () => {
		const now = Date.now();
		const fx = fixture(EVIDENCE, FILES);
		const s = session(fx);
		await s.prompt();
		edit(fx, "docs/b.md", "# b changed\n");
		touch(join(fx.root, "docs/b.md"), now - 60_000);
		put(fx.root, { ".omp/verify/runs/run1/empty.txt": "" });
		touch(join(fx.root, ".omp/verify/runs/run1/empty.txt"), now - 30_000);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain("no manifest.json");
		expect(refused?.reason).toContain("non-empty");
	}, 30_000);

	test("(item 8) an empty waiver does not waive the evidence; one with a reason does", async () => {
		const now = Date.now();
		const fx = fixture(EVIDENCE, FILES);
		const s = session(fx);
		await s.prompt();
		edit(fx, "docs/b.md", "# b changed\n");
		touch(join(fx.root, "docs/b.md"), now - 60_000);
		put(fx.root, { ".omp/verify/runs/waiver-docs.md": "" });
		touch(join(fx.root, ".omp/verify/runs/waiver-docs.md"), now - 30_000);
		expect((await s.stop())?.decision).toBe("block");
		put(fx.root, { ".omp/verify/runs/waiver-docs.md": "The surface cannot be driven here.\n" });
		touch(join(fx.root, ".omp/verify/runs/waiver-docs.md"), now - 20_000);
		expect(await s.stop()).toBeUndefined();
	}, 30_000);
});

describe("done gate logs: gate.jsonl rotates", () => {
	const filler = `${JSON.stringify({ at: "2026-11-16T01:00:00.000Z", outcome: {}, pad: "x".repeat(2000) })}\n`;
	const full = () => filler.repeat(Math.ceil(MAX_LOG_BYTES / filler.length));
	const row = (note: string): GateRow => ({ at: new Date().toISOString(), session: "s", cwd: "/w", repos: [], changed: 0, skills: [], outcome: {}, warnings: [note] });

	test("(item 8) the limit is 5 MiB", () => {
		expect(MAX_LOG_BYTES).toBe(5 * 1024 * 1024);
	});

	test("(item 8) a stop that finds the log at 5 MiB moves it to gate.jsonl.1 and starts a fresh gate.jsonl with its own row", async () => {
		const fx = fixture(undefined);
		mkdirSync(join(fx.base, "logs"), { recursive: true });
		const log = join(fx.base, "logs", "gate.jsonl");
		writeFileSync(log, full());
		const before = statSync(log).size;
		expect(before).toBeGreaterThanOrEqual(MAX_LOG_BYTES);
		const s = session(fx);
		await s.prompt();
		edit(fx, "docs/b.md", "# changed\n");
		expect(await s.stop()).toBeUndefined();
		expect(statSync(`${log}.1`).size).toBe(before);
		expect(rows(fx)).toHaveLength(1);
	}, 30_000);

	test("(item 8) a log under the limit is appended to, and a second rotation replaces the first .1", async () => {
		const fx = fixture(undefined);
		const log = join(fx.base, "logs", "gate.jsonl");
		appendRow(row("first"));
		appendRow(row("second"));
		expect(rows(fx).map(item => item.warnings)).toEqual([["first"], ["second"]]);
		expect(() => statSync(`${log}.1`)).toThrow();
		writeFileSync(log, full());
		appendRow(row("third"));
		expect(rows(fx).map(item => item.warnings)).toEqual([["third"]]);
		writeFileSync(log, `${full()}${filler}`);
		const second = statSync(log).size;
		appendRow(row("fourth"));
		expect(statSync(`${log}.1`).size).toBe(second);
		expect(rows(fx).map(item => item.warnings)).toEqual([["fourth"]]);
		expect(gateLogFile()).toBe(log);
	}, 30_000);
});

describe("done gate logs: gate-stats reads the log line by line", () => {
	const line = (at: string, extra: Record<string, unknown> = {}) => JSON.stringify({ at, session: "s", cwd: "/w", changed: 1, skills: [], outcome: { "/r": "pass" }, ...extra });
	const now = Date.parse("2026-11-16T12:00:00.000Z");

	test("(item 8) readRows reads gate.jsonl.1 then gate.jsonl, oldest first, and counts the unreadable lines of both", () => {
		const fx = fixture(undefined);
		const log = join(fx.base, "logs", "gate.jsonl");
		mkdirSync(join(fx.base, "logs"), { recursive: true });
		writeFileSync(`${log}.1`, `${line("2026-11-16T01:00:00.000Z")}\nnot json\n${line("2026-11-16T01:05:00.000Z")}\n`);
		writeFileSync(log, `${line("2026-11-16T02:00:00.000Z")}\n\n{"at": 1}\n${line("2026-11-16T02:05:00.000Z")}`);
		const { rows: read, skipped } = readRows(log, 7, now);
		expect(read.map(item => item.at)).toEqual(["2026-11-16T01:00:00.000Z", "2026-11-16T01:05:00.000Z", "2026-11-16T02:00:00.000Z", "2026-11-16T02:05:00.000Z"]);
		expect(skipped).toBe(2);
	}, 30_000);

	test("(item 8) a missing .1 or a missing log is no error", () => {
		const fx = fixture(undefined);
		const log = join(fx.base, "logs", "gate.jsonl");
		mkdirSync(join(fx.base, "logs"), { recursive: true });
		expect(readRows(log, 7, now)).toEqual({ rows: [], skipped: 0 });
		writeFileSync(`${log}.1`, `${line("2026-11-16T01:00:00.000Z")}\n`);
		expect(readRows(log, 7, now).rows).toHaveLength(1);
	}, 30_000);

	test("(item 8) no whole-file read: a line that straddles a chunk boundary, with a multibyte character cut by it, comes out whole", () => {
		const fx = fixture(undefined);
		const log = join(fx.base, "logs", "gate.jsonl");
		mkdirSync(join(fx.base, "logs"), { recursive: true });
		const head = '{"at":"2026-11-16T01:00:00.000Z","outcome":{},"cwd":"';
		const cwd = `${"x".repeat(LOG_CHUNK_BYTES - 1 - head.length)}é${"y".repeat(300)}`;
		const first = `${head}${cwd}"}`;
		expect(Buffer.byteLength(first.slice(0, head.length + cwd.indexOf("é")))).toBe(LOG_CHUNK_BYTES - 1);
		const many = Array.from({ length: 2000 }, (_, index) => line(`2026-11-16T03:${String(index % 60).padStart(2, "0")}:00.000Z`, { cwd: `/w/é/${index}` }));
		writeFileSync(log, `${first}\n${many.join("\n")}\n`);
		const spy = spyOn(fs, "readFileSync");
		try {
			const { rows: read, skipped } = readRows(log, 7, now);
			expect(spy).not.toHaveBeenCalled();
			expect(skipped).toBe(0);
			expect(read).toHaveLength(2001);
			expect(read.find(item => item.cwd === cwd)?.cwd).toBe(cwd);
			expect(read.filter(item => item.cwd.startsWith("/w/é/"))).toHaveLength(2000);
		} finally {
			spy.mockRestore();
		}
	}, 30_000);
});

describe("done gate logs: check durations", () => {
	const logRows = (fx: Fixture): Record<string, unknown>[] => {
		const file = join(fx.base, "logs", "gate.jsonl");
		const parsed: unknown[] = existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map(text => JSON.parse(text)) : [];
		return parsed.filter(isRecord);
	};
	const checkRows = (fx: Fixture) => logRows(fx).filter(row => typeof row.check === "string");

	test("a passing check and a timed-out check each leave a row with the check name, the repo, both times and the duration", async () => {
		const fx = fixture({ checks: [] });
		commitGate(fx, {
			checks: [
				{ name: "quick", command: "sleep 0.3", paths: ["src/**"], timeoutSec: 60 },
				{ name: "hang", command: "sleep 30", paths: ["src/**"], timeoutSec: 1 },
			],
		});
		const s = session(fx);
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		expect((await s.stop())?.decision).toBe("block");
		const byName = new Map(checkRows(fx).map(row => [row.check, row]));
		const quick = byName.get("quick");
		const hang = byName.get("hang");
		expect(quick).toMatchObject({ repo: fx.root, result: "pass" });
		expect(hang).toMatchObject({ repo: fx.root, result: "timeout" });
		expect(Number(quick?.durationMs)).toBeGreaterThanOrEqual(250);
		expect(Number(quick?.durationMs)).toBeLessThan(5000);
		expect(Number(hang?.durationMs)).toBeGreaterThanOrEqual(1000);
		expect(Number(hang?.durationMs)).toBeLessThan(10_000);
		for (const row of [quick, hang]) expect(Date.parse(String(row?.endedAt)) - Date.parse(String(row?.startedAt))).toBeGreaterThanOrEqual(Number(row?.durationMs) - 5);
	}, 30_000);

	test("a failing check and a cancelled check are told apart from a passing one", async () => {
		const fx = fixture({ checks: [] });
		commitGate(fx, { checks: [{ name: "bad", command: "exit 3", paths: ["src/**"], timeoutSec: 60 }] });
		const s = session(fx);
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		expect((await s.stop())?.decision).toBe("block");
		const run = startRun(fx.root, "sleep 30", 60, "slow");
		run.cancel();
		await run.promise;
		expect(checkRows(fx).map(row => [row.check, row.result])).toEqual([
			["bad", "fail"],
			["slow", "cancelled"],
		]);
	}, 30_000);

	test("a check row is neither a stop nor a malformed line for the stats", () => {
		const fx = fixture(undefined);
		const log = join(fx.base, "logs", "gate.jsonl");
		mkdirSync(join(fx.base, "logs"), { recursive: true });
		const at = new Date().toISOString();
		const stop = JSON.stringify({ at, session: "s", cwd: "/w", repos: ["/w"], changed: 1, skills: [], outcome: { "/w": "pass" } });
		const check = JSON.stringify({ at, check: "tests", repo: "/w", startedAt: at, endedAt: at, durationMs: 12, result: "pass" });
		writeFileSync(log, `${stop}\n${check}\n`);
		expect(readRows(log, 7)).toMatchObject({ skipped: 0, rows: [{ cwd: "/w" }] });
		expect(readRows(log, 7).rows).toHaveLength(1);
	});
});
