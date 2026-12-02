import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "../../skills/decision-log/scripts/log.sh");
const header = "ts\tphase\tdecision\twhy\tevidence\tresult";

let dir = "";

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "decision-log-"));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(...args: string[]) {
	const r = Bun.spawnSync(["bash", script, ...args], { cwd: dir });
	return { out: r.stdout.toString(), err: r.stderr.toString(), exitCode: r.exitCode };
}

function append(logfile: string, tag: string, evidence = "-") {
	return run(logfile, "p", `decision-${tag}`, "why", evidence, "ok");
}

describe("decision log", () => {
	test("appends a header once and a row", () => {
		const logfile = join(dir, "log.tsv");
		expect(append(logfile, "1").exitCode).toBe(0);
		expect(append(logfile, "2").exitCode).toBe(0);
		const lines = readFileSync(logfile, "utf8").trimEnd().split("\n");
		expect(lines[0]).toBe(header);
		expect(lines).toHaveLength(3);
	});

	test("concurrent first use writes exactly one header and every row (30 trials)", async () => {
		for (let trial = 0; trial < 30; trial++) {
			const logfile = join(dir, `trial-${trial}.tsv`);
			const procs = Array.from({ length: 8 }, (_, i) =>
				Bun.spawn(["bash", script, logfile, "p", `decision-${i}`, "why", "-", "ok"], { stdout: "pipe", stderr: "pipe" }),
			);
			const codes = await Promise.all(procs.map(p => p.exited));
			expect(codes).toEqual(Array(8).fill(0));
			const lines = readFileSync(logfile, "utf8").trimEnd().split("\n");
			expect(lines.filter(l => l === header)).toHaveLength(1);
			expect(lines[0]).toBe(header);
			expect(lines).toHaveLength(9);
			expect(new Set(lines.slice(1).map(l => l.split("\t")[2])).size).toBe(8);
		}
	}, 120_000);

	test("a log without a trailing newline gets one before the new row", () => {
		const logfile = join(dir, "log.tsv");
		writeFileSync(logfile, `${header}\n2026-01-01T00:00:00Z\tp\td\tw\t-\tok`);
		expect(append(logfile, "2").exitCode).toBe(0);
		const lines = readFileSync(logfile, "utf8").split("\n");
		expect(lines).toHaveLength(4);
		expect(lines[1]).toBe("2026-01-01T00:00:00Z\tp\td\tw\t-\tok");
		expect(lines[2].split("\t")[2]).toBe("decision-2");
		expect(lines[3]).toBe("");
	});

	test("--check fails on a broken evidence path in a last row without a trailing newline", () => {
		const logfile = join(dir, "log.tsv");
		writeFileSync(logfile, `${header}\n2026-01-01T00:00:00Z\tp\td\tw\tmissing/file.ts\tok`);
		const r = run("--check", logfile);
		expect(r.exitCode).toBe(1);
		expect(r.out).toContain("path not found: missing/file.ts");
	});

	test("--check passes when every evidence cell resolves", () => {
		const logfile = join(dir, "log.tsv");
		writeFileSync(join(dir, "real.txt"), "x");
		writeFileSync(logfile, `${header}\n2026-01-01T00:00:00Z\tp\td\tw\t${dir}/real.txt\tok\n`);
		const r = run("--check", logfile);
		expect(r.exitCode).toBe(0);
		expect(r.out).toContain("ok: all evidence resolves");
	});

	test("--check skips a row a later row supersedes, and still fails a broken row nothing supersedes", () => {
		const logfile = join(dir, "log.tsv");
		writeFileSync(join(dir, "real.txt"), "x");
		const rows = [
			header,
			"2026-01-01T00:00:00Z\tp\td\tw\tgone/a.ts\tok",
			`2026-01-01T00:05:00Z\tp\tsupersedes 2026-01-01T00:00:00Z: fixed pointer\tw\t${dir}/real.txt\tok`,
		];
		writeFileSync(logfile, `${rows.join("\n")}\n`);
		expect(run("--check", logfile).exitCode).toBe(0);
		writeFileSync(logfile, `${[...rows, "2026-01-01T00:09:00Z\tp\td\tw\tgone/b.ts\tok"].join("\n")}\n`);
		const r = run("--check", logfile);
		expect(r.exitCode).toBe(1);
		expect(r.out).toContain("path not found: gone/b.ts");
		expect(r.out).not.toContain("gone/a.ts");
	});

	test("--check still checks rows that share the superseded timestamp, since the pointer cannot tell them apart", () => {
		const logfile = join(dir, "log.tsv");
		writeFileSync(join(dir, "real.txt"), "x");
		const rows = [
			header,
			"2026-01-01T00:00:00Z\tp\td\tw\tgone/a.ts\tok",
			"2026-01-01T00:00:00Z\tp\td\tw\tgone/c.ts\tok",
			`2026-01-01T00:05:00Z\tp\tsupersedes 2026-01-01T00:00:00Z: fixed pointer\tw\t${dir}/real.txt\tok`,
		];
		writeFileSync(logfile, `${rows.join("\n")}\n`);
		const r = run("--check", logfile);
		expect(r.exitCode).toBe(1);
		expect(r.out).toContain("path not found: gone/a.ts");
		expect(r.out).toContain("path not found: gone/c.ts");
	});
});
