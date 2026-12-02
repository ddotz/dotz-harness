import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { failureStreak, pollingProblem, type BashOutcome } from "../guard/loops.ts";

const fail = (command: string, firstErrorLine: string, exitCode = 1): BashOutcome => ({ command, exitCode, firstErrorLine });
const ok = (command: string): BashOutcome => ({ command, exitCode: 0, firstErrorLine: "" });
const three = (command: string, line: string): BashOutcome[] => [fail(command, line), fail(command, line), fail(command, line)];

describe("failureStreak", () => {
	test("two identical failures give nothing", () => {
		expect(failureStreak(three("bun test", "error: x").slice(0, 2), "bun test")).toEqual({});
	});

	test("three identical failures notice, naming the command and error line", () => {
		const result = failureStreak(three("bun test tests/a.test.ts", "error: expected 1"), "ls");
		expect(result.block).toBeUndefined();
		expect(result.notice).toContain("bun test tests/a.test.ts");
		expect(result.notice).toContain("error: expected 1");
		expect(result.notice).toContain("근본 원인");
	});

	test("a fourth try with the same head is blocked", () => {
		const result = failureStreak(three("bun test a", "error: expected 1"), "bun test b");
		expect(result.notice).toBeUndefined();
		expect(result.block).toContain("error: expected 1");
		expect(result.block).toContain("bun test");
	});

	test("a different head after three failures is not blocked", () => {
		expect(failureStreak(three("bun test", "error: x"), "git status").block).toBeUndefined();
		expect(failureStreak(three("bun test", "error: x"), "bun run build").block).toBeUndefined();
	});

	test("git subcommand is part of the head, global options are skipped", () => {
		const history = three("git -C /repo push origin main", "rejected");
		expect(failureStreak(history, "git push").block).toBeDefined();
		expect(failureStreak(history, "git status").block).toBeUndefined();
		expect(failureStreak(history, "git -c a=b commit -m x").block).toBeUndefined();
	});

	test("wrappers and env assignments do not change the head", () => {
		const history = [fail("FOO=1 sudo timeout 60 npm test", "boom"), fail("npm test", "boom"), fail("cd x && npm test 2>&1 | tail", "boom")];
		expect(failureStreak(history, "env CI=1 npm test").block).toBeDefined();
		expect(failureStreak(history, "npm install").block).toBeUndefined();
	});

	test("digits, /tmp paths and hex ids are normalized in the error line", () => {
		const history = [
			fail("cat /tmp/abc123/x", "ENOENT: no such file /tmp/abc123/out.txt"),
			fail("cat /tmp/zzz999/x", "ENOENT: no such file /tmp/zzz999/out.txt"),
			fail("cat /tmp/q/x", "ENOENT: no such file /private/tmp/q7/out.txt"),
		];
		expect(failureStreak(history, "cat /tmp/other").block).toBeDefined();
		const numbers = [fail("make", "error at line 12"), fail("make", "error at line 340"), fail("make", "error at line 7")];
		expect(failureStreak(numbers, "ls").notice).toBeDefined();
		const hex = [fail("git show", "bad object deadbeef1"), fail("git show", "bad object 0123abcd9f"), fail("git show", "bad object cafebabe42")];
		expect(failureStreak(hex, "ls").notice).toBeDefined();
	});

	test("different error line, exit code, or head do not form a streak", () => {
		expect(failureStreak([fail("bun test", "a"), fail("bun test", "b"), fail("bun test", "a")], "bun test")).toEqual({});
		expect(failureStreak([fail("bun test", "a", 1), fail("bun test", "a", 2), fail("bun test", "a", 1)], "bun test")).toEqual({});
		expect(failureStreak([fail("bun test", "a"), fail("bun run x", "a"), fail("bun test", "a")], "bun test")).toEqual({});
	});

	test("a success resets the streak", () => {
		const history = [...three("bun test", "error: x"), ok("bun test")];
		expect(failureStreak(history, "bun test")).toEqual({});
		const interrupted = [fail("bun test", "error: x"), fail("bun test", "error: x"), ok("bun test"), fail("bun test", "error: x")];
		expect(failureStreak(interrupted, "bun test")).toEqual({});
	});

	test("an older failure run followed by two new failures gives nothing", () => {
		const history = [...three("bun test", "error: x"), ok("ls"), fail("bun test", "error: x"), fail("bun test", "error: x")];
		expect(failureStreak(history, "bun test")).toEqual({});
	});

	test("empty history and a lone success give nothing", () => {
		expect(failureStreak([], "ls")).toEqual({});
		expect(failureStreak([ok("ls")], "ls")).toEqual({});
	});

	test("long streaks keep reporting the count", () => {
		const history = [...three("bun test", "error: x"), fail("bun test", "error: x")];
		expect(failureStreak(history, "bun test").block).toContain("4번");
	});
});

const POLLING_BLOCKS = [
	"sleep 30",
	"sleep 5 && cat /tmp/job.log",
	"sleep 30 && tail -5 /tmp/log && echo checked",
	"while true; do sleep 5; done",
	"while ! test -f /tmp/done; do sleep 2; done",
	"until grep -q finished job.log; do sleep 3; done",
	"for i in 1 2 3 4 5; do sleep 10; cat status.txt; done",
	"while pgrep -f worker >/dev/null; do\n  sleep 5\ndone",
	"while sleep 5; do cat log; done",
	"FOO=1 sleep 20",
	"cat log && sleep 30 && cat log",
	"sleep 5 &&\n  tail log",
];

const POLLING_PASSES = [
	"bun test",
	"bun test tests/a.test.ts",
	"timeout 30 sleep 5",
	"bash poll.sh",
	"./wait-for-server.sh",
	"echo sleep",
	"sleep 5 && bun test",
	"sleep 3 && curl -s localhost:3000/health",
	"cat > poll.sh <<'EOF'\nwhile true; do sleep 5; done\nEOF",
	"cat > poll.sh <<EOF\nsleep 30\ncat log\nEOF",
	"git commit -m 'fix: remove sleep 30' ",
	"python3 -c 'import time; time.sleep(5)'",
	"npm run sleep-test",
];

describe("pollingProblem", () => {
	test.each(POLLING_BLOCKS)("blocks with running jobs: %p", command => {
		const problem = pollingProblem(command, 2);
		expect(problem).toBeDefined();
		expect(problem).toContain("wait");
		expect(problem).toContain("2");
	});

	test.each(POLLING_PASSES)("passes with running jobs: %p", command => {
		expect(pollingProblem(command, 2)).toBeUndefined();
	});

	test("passes with no running jobs", () => {
		for (const command of POLLING_BLOCKS) expect(pollingProblem(command, 0)).toBeUndefined();
	});

	test("property: commands without sleep are never refused", () => {
		fc.assert(
			fc.property(fc.string(), fc.integer({ min: 0, max: 5 }), (command, jobs) => {
				fc.pre(!command.includes("sleep"));
				return pollingProblem(command, jobs) === undefined;
			}),
		);
		fc.assert(
			fc.property(fc.constantFrom("while true; do cat log; done", "until test -f x; do ls; done", "cat log && tail log", "bun test"), fc.integer({ min: 1, max: 5 }), (command, jobs) => pollingProblem(command, jobs) === undefined),
		);
	});

	test("property: a bare sleep with running jobs is always refused", () => {
		fc.assert(fc.property(fc.integer({ min: 1, max: 3600 }), fc.integer({ min: 1, max: 5 }), (seconds, jobs) => pollingProblem(`sleep ${seconds}`, jobs) !== undefined));
	});
});
