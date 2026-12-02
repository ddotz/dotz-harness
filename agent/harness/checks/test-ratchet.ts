import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface Baseline {
	testLines: number;
	fastSeconds: number;
}

const HARNESS = join(import.meta.dir, "..");
const BASELINE_FILE = join(import.meta.dir, "test-ratchet.json");
const TESTS_PATHSPEC = "agent/harness/tests/*.ts";
const CATCHES = /^Catches:\s*\S/;

function git(...args: string[]): string {
	const run = Bun.spawnSync(["git", ...args], { stderr: "pipe" });
	if (run.exitCode > 1) {
		console.error(`test-ratchet: git ${args[0]} failed: ${run.stderr.toString().trim()}`);
		process.exit(1);
	}
	return run.stdout.toString();
}

function stagedTestLines(): number {
	const root = git("rev-parse", "--show-toplevel").trim();
	const counts = git("-C", root, "grep", "--cached", "-c", "-e", "", "--", TESTS_PATHSPEC);
	return counts
		.split("\n")
		.filter(Boolean)
		.reduce((sum, row) => sum + Number(row.slice(row.lastIndexOf(":") + 1)), 0);
}

function flag(name: string): string | undefined {
	const at = process.argv.indexOf(name);
	return at < 0 ? undefined : process.argv[at + 1];
}

function measureFastSeconds(): number {
	const run = Bun.spawnSync(["bun", "checks/run-tests.ts", "fast"], { cwd: HARNESS, stdout: "pipe", stderr: "inherit" });
	const lastLine = run.stdout.toString().trim().split("\n").pop() ?? "";
	const wall = /, ([\d.]+) s wall, ok$/.exec(lastLine);
	if (run.exitCode !== 0 || !wall) {
		console.error(`test-ratchet: the fast set did not finish ok, nothing recorded: ${lastLine}`);
		process.exit(1);
	}
	return Number(wall[1]);
}

if (process.argv.includes("--record")) {
	const given = flag("--fast-seconds");
	const fastSeconds = given === undefined ? measureFastSeconds() : Number(given);
	if (!Number.isFinite(fastSeconds) || fastSeconds <= 0) {
		console.error("test-ratchet: --fast-seconds needs a positive number");
		process.exit(2);
	}
	const baseline: Baseline = { testLines: stagedTestLines(), fastSeconds };
	writeFileSync(BASELINE_FILE, `${JSON.stringify(baseline, null, "\t")}\n`);
	console.log(`test-ratchet: recorded ${baseline.testLines} test lines, fast set ${baseline.fastSeconds} s`);
	process.exit(0);
}

const messageFile = flag("--check");
if (!messageFile) {
	console.error("usage: bun checks/test-ratchet.ts --record [--fast-seconds N] | --check <commit-msg-file>");
	process.exit(2);
}
let baseline: Baseline;
try {
	baseline = JSON.parse(readFileSync(BASELINE_FILE, "utf8")) as Baseline;
} catch {
	console.error("test-ratchet: no baseline; run `bun checks/test-ratchet.ts --record`");
	process.exit(1);
}
const now = stagedTestLines();
if (now <= baseline.testLines) process.exit(0);
const body = readFileSync(messageFile, "utf8")
	.split("\n")
	.filter(line => !line.startsWith("#"))
	.slice(1);
if (body.some(line => CATCHES.test(line))) process.exit(0);
console.error(`test-ratchet: the tests grow from ${baseline.testLines} to ${now} lines; add a body line "Catches: <the bug the new test catches>" to the commit message, or delete tests (record the new size with \`bun checks/test-ratchet.ts --record\`).`);
process.exit(1);
