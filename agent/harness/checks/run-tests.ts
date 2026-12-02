import { cpus } from "node:os";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const HARNESS = join(import.meta.dir, "..");
const TIMINGS_FILE = join(import.meta.dir, "test-timings.json");
const SHARD_ENV = "HARNESS_TEST_SHARDS";
const MAX_SHARDS = 4;

/** The test files of each set, named without the `tests/` directory and the `.test.ts` ending; every file under `tests/` belongs to exactly one. */
export const TEST_SETS = {
	fast: [
		"agent-home",
		"check-plan",
		"checkouts-argv",
		"checkouts-redirect",
		"checkouts-slots",
		"checkouts-zsh",
		"comment-scan",
		"decision-log",
		"done-gate-cancel",
		"done-gate-errors",
		"done-gate-logs",
		"done-gate-switch",
		"done-gate-why",
		"escape-properties",
		"evals",
		"evidence-manifest",
		"gate-async-races",
		"gate-dotz",
		"gate-early-land",
		"gate-plaintext",
		"gate-ran",
		"gate-run-leak",
		"gate-slot-redirect",
		"gate-stats",
		"gate-ulw-nudge",
		"guard-blocks",
		"guard-deletion",
		"guard-eval",
		"guard-evidence-writes",
		"guard-hook-followups",
		"guard-hook-shell-rules",
		"guard-limit-lift",
		"guard-loops",
		"guard-mask",
		"guard-open-mistakes",
		"guard-output-cap",
		"guard-properties",
		"guard-spawn-rules",
		"guard-split-parity",
		"guard-usage-wait",
		"handoff-resume",
		"harness-tools-hygiene",
		"harness-tools-health",
		"host-imports",
		"hosts-stop",
		"hygiene-worktrees",
		"interim-language",
		"loop-mode",
		"mistakes",
		"model-tiers",
		"notice-language",
		"orchestrator-guard",
		"outcomes",
		"peer-bus",
		"peer-bus-claims",
		"pre-commit-hook",
		"reply-stages",
		"reply-stops",
		"rules",
		"scaling",
		"session-restart",
		"setup-verify",
		"state-prune",
		"show-report",
		"skills-graph",
		"test-ratchet",
		"test-sets",
		"token-audit",
		"tool-paths-dirs",
		"tool-paths-skills",
		"watch-pr-cli",
		"watch-pr-github",
		"watch-pr-policy",
		"worker-size",
	],
	gate: [
		"done-gate",
		"done-gate-base",
		"done-gate-bootstrap",
		"done-gate-defects",
		"done-gate-floor",
		"done-gate-inputs",
		"done-gate-lifecycle",
		"done-gate-moves-compound",
		"done-gate-patch-writes",
		"done-gate-stages",
		"escape",
		"gate-bootstrap",
		"gate-churn",
		"gate-boundaries",
		"gate-early-notices",
		"gate-forms",
		"gate-landing",
		"gate-superseded",
		"done-gate-feedback",
		"gate-async-break",
		"gate-async-checks",
		"gate-async-held",
		"gate-report",
		"gate-shared-runs",
	],
	guard: [
		"checkouts-launch",
		"checkouts-lock",
		"checkouts-ovnfs",
		"checkouts-place",
		"checkouts-report",
		"guard-hook",
		"guard-inline-code",
		"guard-shell-oracle",
		"mistakes-proof",
		"ship",
		"worktree-audit",
		"worker-bin",
	],
} as const satisfies Record<string, readonly string[]>;

/** Every name `bun checks/run-tests.ts` accepts: the three sets and their union. */
export const SET_NAMES = ["fast", "gate", "guard", "all"] as const;
export type SetName = (typeof SET_NAMES)[number];

type Timings = Readonly<Record<string, number>>;

/** The test files of a set, as paths relative to the harness directory. */
export function testFiles(set: SetName): string[] {
	const names = set === "all" ? Object.values(TEST_SETS).flat() : TEST_SETS[set];
	return names.map(name => `tests/${name}.test.ts`);
}

/** The number of shards: `min(4, cpus / 2)` and at least 1, or the positive integer in `override`. */
export function shardCount(cpuCount: number, override: string | undefined): number {
	const requested = Number(override);
	if (Number.isInteger(requested) && requested > 0) return requested;
	return Math.max(1, Math.min(MAX_SHARDS, Math.floor(cpuCount / 2)));
}

function nameOf(file: string): string {
	return file.slice("tests/".length, -".test.ts".length);
}

function median(values: readonly number[]): number {
	if (values.length === 0) return 1;
	const sorted = [...values].sort((left, right) => left - right);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** Splits `files` into at most `count` non-empty shards of about equal recorded time: longest file first into the lightest shard. A file without a record weighs the median of the records. */
export function balanceShards(files: readonly string[], timings: Timings, count: number): string[][] {
	const unknown = median(Object.values(timings));
	const weight = (file: string): number => timings[nameOf(file)] ?? unknown;
	const ordered = [...files].sort((left, right) => weight(right) - weight(left) || left.localeCompare(right, "en"));
	const shards: { files: string[]; total: number }[] = Array.from({ length: Math.max(1, count) }, () => ({ files: [], total: 0 }));
	for (const file of ordered) {
		const lightest = shards.reduce((best, shard) => (shard.total < best.total ? shard : best));
		lightest.files.push(file);
		lightest.total += weight(file);
	}
	return shards.filter(shard => shard.files.length > 0).map(shard => shard.files);
}

function readTimings(): Record<string, number> {
	return JSON.parse(readFileSync(TIMINGS_FILE, "utf8")) as Record<string, number>;
}

interface Finished {
	seconds: number;
	exitCode: number;
	output: string;
}

async function bunTest(files: readonly string[]): Promise<Finished> {
	const started = performance.now();
	const child = Bun.spawn(["sh", "-c", 'exec bun test "$@" 2>&1', "sh", ...files], { cwd: HARNESS, stdout: "pipe" });
	const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
	return { seconds: (performance.now() - started) / 1000, exitCode, output };
}

function counted(output: string, word: "pass" | "fail"): number {
	return Number(new RegExp(`^\\s*(\\d+) ${word}$`, "m").exec(output)?.[1] ?? 0);
}

async function runSet(set: SetName): Promise<boolean> {
	const files = testFiles(set);
	const shards = balanceShards(files, readTimings(), shardCount(cpus().length, process.env[SHARD_ENV]));
	const started = performance.now();
	const finished = await Promise.all(shards.map(shard => bunTest(shard)));
	finished.forEach((result, index) => {
		const verdict = result.exitCode === 0 ? "ok" : `FAILED (exit ${result.exitCode})`;
		console.log(`${set} shard ${index + 1}/${shards.length}: ${shards[index].length} files, ${result.seconds.toFixed(1)} s, ${counted(result.output, "pass")} pass, ${counted(result.output, "fail")} fail, ${verdict}`);
	});
	const noise = /^(\((pass|skip|todo)\) |bun test v|Ran \d+ tests|\s*\d+ (pass|fail|skip|todo|error|errors|expect\(\) calls)$|\S+\.test\.ts:$|\s*$)/;
	for (const [index, result] of finished.entries()) {
		if (result.exitCode === 0) continue;
		const kept = result.output.split("\n").filter(line => !noise.test(line));
		console.log(`\n--- ${set} shard ${index + 1}/${shards.length}: failures ---\n${kept.join("\n")}`);
	}
	const failed = finished.some(result => result.exitCode !== 0);
	console.log(`${set}: ${files.length} files in ${shards.length} shards, ${((performance.now() - started) / 1000).toFixed(1)} s wall, ${failed ? "FAILED" : "ok"}`);
	return !failed;
}

async function recordTimings(set: SetName): Promise<boolean> {
	const recorded = readTimings();
	for (const file of testFiles(set)) {
		const result = await bunTest([file]);
		if (result.exitCode !== 0) {
			console.log(`${file} failed; the timing table is left as it was\n${result.output}`);
			return false;
		}
		recorded[nameOf(file)] = Math.round(result.seconds * 10) / 10;
		console.log(`${file}: ${recorded[nameOf(file)].toFixed(1)} s`);
	}
	const sorted = Object.fromEntries(Object.entries(recorded).sort(([left], [right]) => left.localeCompare(right, "en")));
	writeFileSync(TIMINGS_FILE, `${JSON.stringify(sorted, null, "\t")}\n`);
	return true;
}

function isSetName(text: string): text is SetName {
	return SET_NAMES.some(name => name === text);
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const record = args.includes("--record");
	const named = args.filter(arg => arg !== "--record");
	const set = named[0] ?? (record ? "all" : "");
	if (named.length > 1 || !isSetName(set)) {
		console.error(`usage: bun checks/run-tests.ts <${SET_NAMES.join("|")}> | --record [${SET_NAMES.join("|")}]`);
		process.exitCode = 2;
	} else {
		process.exitCode = (await (record ? recordTimings(set) : runSet(set))) ? 0 : 1;
	}
}
