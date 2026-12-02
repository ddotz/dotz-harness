import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countable, parseRow, render, skillUseLines, summarize, workerUseLines, workerUses } from "../gate-stats.ts";
import type { Row } from "../gate-stats.ts";

const row = (at: string, cwd: string, outcome: string, changed = 1): Row => ({ at, session: cwd, cwd, repos: [cwd], changed, skills: [], outcome: { [cwd]: outcome } });

const sandbox = [
	row("2026-11-16T19:29:43.000Z", "/tmp/gate-c1", "blocked"),
	row("2026-11-16T19:29:50.000Z", "/tmp/gate-c1", "fixed"),
	row("2026-11-16T20:00:00.000Z", "/private/tmp/dv/l1", "blocked"),
	row("2026-11-16T20:00:05.000Z", "/private/tmp/dv/l1", "fixed"),
	row("2026-11-16T21:00:00.000Z", join(tmpdir(), "scratch"), "blocked"),
];
const real = [row("2026-11-17T06:44:57.000Z", "/Users/someone/tmp", "pass"), row("2026-11-17T12:12:35.000Z", "/Users/someone/Code/repo", "pass")];

test("gate verification sandboxes in temp directories are not counted as work, while a home folder named tmp is", () => {
	const scope = countable([...sandbox, ...real]);
	expect(scope.excluded).toBe(sandbox.length);
	expect(scope.rows.map(r => r.cwd)).toEqual(real.map(r => r.cwd));
	expect(summarize(scope.rows).firstTryPass).toBe(2);
	expect(summarize(scope.rows).blockedRuns).toBe(0);
});

test("the span reports the hours the counted rows cover, not the window asked for", () => {
	const scope = countable([...sandbox, ...real]);
	expect(scope.first).toBe(real[0].at);
	expect(scope.spanHours).toBeCloseTo(5.5, 1);
	expect(countable(sandbox)).toEqual({ rows: [], excluded: sandbox.length, spanHours: 0 });
});

test("skill use counts runs, not stops, per skill and per playbook, and lists the installed skills no run read", () => {
	const read = (at: string, session: string, outcome: string, skills: string[], skillFiles?: string[]): Row => ({ ...row(at, session, outcome), session, skills, ...(skillFiles ? { skillFiles } : {}) });
	const rows = [
		read("2026-11-17T10:00:00.000Z", "a", "blocked", ["ulw", "kami"], ["ulw/playbooks/feature.md", "kami/references/a.md"]),
		read("2026-11-17T10:05:00.000Z", "a", "fixed", ["ulw"], ["ulw/playbooks/feature.md"]),
		read("2026-11-17T11:00:00.000Z", "b", "pass", ["ulw"], ["ulw/playbooks/audit.md"]),
		read("2026-11-17T12:00:00.000Z", "c", "pass", []),
	];
	expect(skillUseLines(rows, ["kami", "ulw", "verify", "arena"])).toEqual([
		"runs that read each skill (of 3 runs):",
		"     2  ulw",
		"     1  kami",
		"runs that read each playbook:",
		"     1  ulw/playbooks/audit.md",
		"     1  ulw/playbooks/feature.md",
		"skills with zero reads (2): verify, arena",
	]);
	expect(skillUseLines([], ["verify"])).toEqual(["runs that read each skill (of 0 runs):", "  none", "runs that read each playbook:", "  none", "skills with zero reads (1): verify"]);
});

interface ToolCall {
	type: "toolCall";
	name: string;
	arguments: Record<string, unknown>;
}
const call = (name: string, args: Record<string, unknown>): ToolCall => ({ type: "toolCall", name, arguments: args });
const assistant = (...calls: ToolCall[]) => JSON.stringify({ type: "message", message: { role: "assistant", content: calls } });
const injection = (...rules: string[]) => JSON.stringify({ type: "ttsr_injection", injectedRules: rules });

function sessions(): { root: string; workers: string } {
	const root = mkdtempSync(join(tmpdir(), "gate-stats-sessions-"));
	const slug = join(root, "-repo");
	const workers = join(slug, "2026-11-19T01-00-00_abc");
	mkdirSync(workers, { recursive: true });
	writeFileSync(join(slug, "2026-11-19T01-00-00_abc.jsonl"), `${assistant(call("read", { path: "skill://ulw" }), call("read", { path: "skill://typescript-best-practices" }))}\n`);
	writeFileSync(join(workers, "changes.jsonl"), `${assistant(call("read", { path: "skill://ulw" }))}\n`);
	writeFileSync(
		join(workers, "InputBoundary.jsonl"),
		[
			assistant(call("read", { path: "skill://pbt" }), call("bash", { command: "cat ~/.omp/agent/skills/pbt/SKILL.md" })),
			"{not json",
			injection("typescript", "tests"),
			assistant(call("read", { path: "skill://pbt/references/x.md" }), call("read", { path: "skill://typescript-best-practices" })),
			injection("typescript"),
		].join("\n"),
	);
	writeFileSync(join(workers, "Other.jsonl"), `${assistant(call("read", { path: "skill://bombadil" }), call("read", { path: "src/a.ts" }))}\n${injection("typescript")}\n`);
	writeFileSync(join(workers, "NoMessages.jsonl"), `${injection("tests")}\n`);
	return { root, workers };
}

test("worker use counts each worker once per skill and rule, and skips main sessions, changes.jsonl and workers without an assistant message", () => {
	const { root } = sessions();
	try {
		const uses = workerUses(7, root);
		expect(uses.map(use => use.file.split("/").pop())).toEqual(["InputBoundary.jsonl", "Other.jsonl"]);
		expect(uses.map(use => use.skills)).toEqual([["pbt", "typescript-best-practices"], ["bombadil"]]);
		expect(uses.map(use => use.rules)).toEqual([["tests", "typescript"], ["typescript"]]);
		expect(workerUseLines(uses)).toEqual([
			"workers scanned: 2",
			"workers that read each skill:",
			"     1  bombadil",
			"     1  pbt",
			"     1  typescript-best-practices",
			"workers that got each injected rule:",
			"     2  typescript",
			"     1  tests",
			"workers that read typescript-best-practices: 1",
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("worker use skips workers last modified before the window and lists none for an empty or missing root", () => {
	const { root, workers } = sessions();
	try {
		const now = Date.now();
		const old = new Date(now - 3 * 86_400_000);
		utimesSync(join(workers, "Other.jsonl"), old, old);
		expect(workerUses(2, root, now).map(use => use.file.split("/").pop())).toEqual(["InputBoundary.jsonl"]);
		expect(workerUses(5, root, now)).toHaveLength(2);
		expect(workerUses(7, join(root, "missing"))).toEqual([]);
		expect(workerUseLines([])).toEqual(["workers scanned: 0", "workers that read each skill:", "  none", "workers that got each injected rule:", "  none", "workers that read typescript-best-practices: 0"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

const slotRow = (at: string, session: string, slot: string, folder: string | undefined, outcome: string): Row => ({ ...row(at, slot, outcome), session, ...(folder === undefined ? {} : { folder: { [slot]: folder } }) });

test("rows of two slots of one folder form one group whose counts are the sum, labelled by the folder with the slot count", () => {
	const rows = [
		slotRow("2026-11-20T10:00:00.000Z", "a", "/Users/x/checkouts/main-proj-1", "/Users/x/Code/proj", "no-gate"),
		slotRow("2026-11-20T11:00:00.000Z", "b", "/Users/x/checkouts/main-proj-2", "/Users/x/Code/proj", "no-gate"),
		slotRow("2026-11-20T12:00:00.000Z", "c", "/Users/x/checkouts/main-proj-1", "/Users/x/Code/proj", "no-gate"),
	];
	const summary = summarize(rows);
	expect(summary.noGate).toEqual({ "/Users/x/Code/proj": 3 });
	expect(summary.slots).toEqual({ "/Users/x/Code/proj": 2 });
	expect(render(summary, 7)).toContain("     3  /Users/x/Code/proj (2 slots)");
});

test("a folder with rows from one slot shows no slot count, and rows without a folder are grouped by their own repo", () => {
	const rows = [
		slotRow("2026-11-20T10:00:00.000Z", "a", "/Users/x/checkouts/main-proj-1", "/Users/x/Code/proj", "no-gate"),
		slotRow("2026-11-20T11:00:00.000Z", "b", "/Users/x/checkouts/main-old-1", undefined, "no-gate"),
		slotRow("2026-11-20T12:00:00.000Z", "c", "/Users/x/checkouts/main-old-2", undefined, "no-gate"),
	];
	const summary = summarize(rows);
	expect(summary.noGate).toEqual({ "/Users/x/Code/proj": 1, "/Users/x/checkouts/main-old-1": 1, "/Users/x/checkouts/main-old-2": 1 });
	expect(summary.slots).toEqual({ "/Users/x/Code/proj": 1 });
	const text = render(summary, 7);
	expect(text).toContain("     1  /Users/x/Code/proj\n");
	expect(text).not.toContain("slots)");
});

test("a row's folder is read from the log line as a map of repo to folder, keeping only non-empty string entries", () => {
	const line = (folder: unknown) => JSON.stringify({ at: "2026-11-20T10:00:00.000Z", cwd: "/s", outcome: { "/s": "pass" }, ...(folder === undefined ? {} : { folder }) });
	expect(parseRow(line({ "/s": "/Users/x/Code/proj" }))?.folder).toEqual({ "/s": "/Users/x/Code/proj" });
	expect(parseRow(line({ "/s": "/Users/x/Code/proj", "/t": 7, "/u": "" }))?.folder).toEqual({ "/s": "/Users/x/Code/proj" });
	expect(parseRow(line(undefined))?.folder).toBeUndefined();
	expect(parseRow(line("/Users/x/Code/proj"))?.folder).toBeUndefined();
	expect(parseRow(line(["/Users/x/Code/proj"]))?.folder).toBeUndefined();
	expect(parseRow(line({}))?.folder).toBeUndefined();
});

test("the folder replaces only the repo the row maps to it, not another repo the stop reached", () => {
	const reached: Row = { ...row("2026-11-20T10:00:00.000Z", "/Users/x/checkouts/main-proj-1/web", "no-gate"), session: "a", folder: { "/Users/x/checkouts/main-proj-1": "/Users/x/Code/proj" }, outcome: { "/Users/x/checkouts/main-proj-1": "no-gate", "/Users/x/Code/other": "no-gate" } };
	expect(summarize([reached]).noGate).toEqual({ "/Users/x/Code/proj": 1, "/Users/x/Code/other": 1 });
});
