// The block-log report reads the rotated file and the live one, so the last-N-days counts survive a rotation.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { summarizeLog } from "../guard-blocks.ts";

const NOW = Date.parse("2026-11-16T12:00:00Z");
const DAY_MS = 86_400_000;

let dir = "";

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "og-blocks-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const row = (daysAgo: number, phase: string, target: string) => JSON.stringify({ at: new Date(NOW - daysAgo * DAY_MS).toISOString(), phase, agentKind: "sub", cwd: "/x", tool: "bash", target });

describe("summarizeLog", () => {
	test("counts the rows of guard-blocks.jsonl.1 and guard-blocks.jsonl together, and drops the rows older than the window", () => {
		writeFileSync(join(dir, "guard-blocks.jsonl.1"), [row(30, "sub-external-block", "git push a"), row(3, "sub-external-block", "git push b"), row(2, "budget-block", "ls")].join("\n") + "\n");
		writeFileSync(join(dir, "guard-blocks.jsonl"), [row(1, "sub-external-block", "gh pr create"), row(0.5, "sub-external-block", "git push c")].join("\n") + "\n");
		const lines = summarizeLog(dir, 7, NOW).split("\n");
		expect(lines[0]).toBe("guard blocks, last 7 day(s): 4");
		expect(lines).toContain("    3  sub-external-block");
		expect(lines).toContain("    1  budget-block");
		expect(lines).toContain("        2  git push");
		expect(lines).toContain("        1  gh pr");
	});

	test("reads either file alone, and says so when there is none", () => {
		expect(summarizeLog(dir, 7, NOW)).toBe(`no block log yet (${join(dir, "guard-blocks.jsonl")})`);
		writeFileSync(join(dir, "guard-blocks.jsonl.1"), `${row(1, "sub-external-block", "git push a")}\n`);
		expect(summarizeLog(dir, 7, NOW)).toContain(": 1");
		rmSync(join(dir, "guard-blocks.jsonl.1"));
		writeFileSync(join(dir, "guard-blocks.jsonl"), `${row(1, "budget-block", "ls")}\n`);
		expect(summarizeLog(dir, 7, NOW)).toContain(": 1");
	});

	test("the rotation lock file next to the log is not read as rows", () => {
		writeFileSync(join(dir, "guard-blocks.jsonl"), `${row(1, "budget-block", "ls")}\n`);
		writeFileSync(join(dir, "guard-blocks.jsonl.lock"), JSON.stringify({ at: new Date(NOW).toISOString(), phase: "lock", agentKind: "sub", cwd: "/x", tool: "bash", target: "ls" }));
		expect(summarizeLog(dir, 7, NOW).split("\n")[0]).toBe("guard blocks, last 7 day(s): 1");
	});
});
