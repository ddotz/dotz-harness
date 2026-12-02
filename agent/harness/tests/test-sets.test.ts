import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { balanceShards, SET_NAMES, shardCount, TEST_SETS, testFiles } from "../checks/run-tests.ts";
import { matchesAny } from "../gate/gate-file.ts";

const HARNESS = join(import.meta.dir, "..");
const onDisk = readdirSync(join(HARNESS, "tests"))
	.filter(name => name.endsWith(".test.ts"))
	.map(name => name.slice(0, -".test.ts".length))
	.sort();

describe("test set membership", () => {
	test("every test file on disk belongs to exactly one of fast, gate and guard", () => {
		const owners = new Map<string, string[]>();
		for (const [set, names] of Object.entries(TEST_SETS)) for (const name of names) owners.set(name, [...(owners.get(name) ?? []), set]);
		const unlisted = onDisk.filter(name => !owners.has(name));
		const doubled = [...owners].filter(([, sets]) => sets.length > 1).map(([name, sets]) => `${name}: ${sets.join(", ")}`);
		expect({ unlisted, doubled }).toEqual({ unlisted: [], doubled: [] });
	});

	test("every listed name is a test file that exists", () => {
		const listed = Object.values(TEST_SETS).flat();
		expect(listed.filter(name => !onDisk.includes(name))).toEqual([]);
	});

	test("all is the three sets together, each file once", () => {
		expect(testFiles("all").sort()).toEqual(onDisk.map(name => `tests/${name}.test.ts`).sort());
		expect(testFiles("fast").every(file => /^tests\/[\w-]+\.test\.ts$/.test(file))).toBe(true);
	});

	const gate = JSON.parse(readFileSync(join(HARNESS, "..", "..", ".omp", "gate.json"), "utf8")) as { checks: { name: string; command: string; paths: string[] }[] };

	test("gate.json runs each set from the runner, the fast set through `bun run test:fast`, and names no set that does not exist", () => {
		const { scripts } = JSON.parse(readFileSync(join(HARNESS, "package.json"), "utf8")) as { scripts: Record<string, string> };
		const commands = gate.checks.map(check => check.command.replace(/bun run ([\w:]+)/g, (whole, script: string) => scripts[script] ?? whole));
		const used = commands.flatMap(command => [...command.matchAll(/checks\/run-tests\.ts (\S+)/g)].map(match => match[1]));
		expect([...used].sort()).toEqual([...SET_NAMES.filter(name => name !== "all")].sort());
	});

	test("the paths of the gate and guard checks cover the test files of their sets, so editing one runs it", () => {
		for (const set of ["gate", "guard"] as const) {
			const check = gate.checks.find(candidate => candidate.command.endsWith(`checks/run-tests.ts ${set}`));
			const uncovered = TEST_SETS[set].map(name => `agent/harness/tests/${name}.test.ts`).filter(file => !matchesAny(check?.paths ?? [], file));
			expect({ set, uncovered }).toEqual({ set, uncovered: [] });
		}
	});

	const REPO = resolve(HARNESS, "..", "..");
	const reach = (roots: string[]): string[] => {
		const seen = new Set<string>();
		const queue = [...roots];
		for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
			if (seen.has(file)) continue;
			seen.add(file);
			const from = dirname(file);
			for (const match of readFileSync(file, "utf8").matchAll(/from "(\.{1,2}\/[^"$]+\.ts)"/g)) {
				const path = resolve(from, match[1]);
				if (existsSync(path) && !path.includes(`${join("harness", "tests")}/`)) queue.push(path);
			}
		}
		return [...seen].map(path => relative(REPO, path)).sort();
	};

	test("every file the gate or guard code imports, directly or through other files, is in the paths of that set's check, so editing it runs the set", () => {
		const [gateCode, guardCode] = ["gate", "guard"].map(dir => readdirSync(join(HARNESS, dir)).filter(name => name.endsWith(".ts")).map(name => join(HARNESS, dir, name)));
		const roots = { gate: [...gateCode, join(REPO, "agent", "extensions", "done-gate.ts")], guard: [...guardCode, join(REPO, "agent", "extensions", "orchestrator-guard.ts")] };
		for (const set of ["gate", "guard"] as const) {
			const check = gate.checks.find(candidate => candidate.command.endsWith(`checks/run-tests.ts ${set}`));
			const uncovered = reach(roots[set]).filter(file => !matchesAny(check?.paths ?? [], file));
			expect({ set, uncovered }).toEqual({ set, uncovered: [] });
		}
	});

	test("every shell script beside the harness is in the paths of some check", () => {
		const scripts = readdirSync(HARNESS).filter(name => name.endsWith(".sh")).map(name => `agent/harness/${name}`);
		expect(scripts.filter(file => !gate.checks.some(check => matchesAny(check.paths, file)))).toEqual([]);
	});
});

describe("balanceShards", () => {
	const files = ["tests/a.test.ts", "tests/b.test.ts", "tests/c.test.ts", "tests/d.test.ts", "tests/e.test.ts", "tests/f.test.ts"];
	const timings = { a: 50, b: 30, c: 20, d: 20, e: 10 };

	test("puts every file in exactly one shard", () => {
		for (const count of [1, 2, 3, 4, 9]) expect(balanceShards(files, timings, count).flat().sort()).toEqual(files);
	});

	test("balances by recorded time and gives an unknown file the median", () => {
		const shards = balanceShards(files, timings, 2);
		const weight = (file: string) => timings[file.slice("tests/".length, -".test.ts".length) as keyof typeof timings] ?? 20;
		const totals = shards.map(shard => shard.reduce((sum, file) => sum + weight(file), 0));
		expect(Math.max(...totals) - Math.min(...totals)).toBeLessThanOrEqual(10);
		expect(shards.length).toBe(2);
	});

	test("never makes an empty shard", () => {
		expect(balanceShards(files.slice(0, 2), timings, 4).every(shard => shard.length > 0)).toBe(true);
		expect(balanceShards([], timings, 4)).toEqual([]);
	});

	test("an order of equal times is stable across runs", () => {
		expect(balanceShards(files, {}, 3)).toEqual(balanceShards([...files].reverse(), {}, 3));
	});
});

describe("shardCount", () => {
	test("is min(4, cpus / 2), at least 1, unless the environment overrides it", () => {
		expect(shardCount(12, undefined)).toBe(4);
		expect(shardCount(4, undefined)).toBe(2);
		expect(shardCount(1, undefined)).toBe(1);
		expect(shardCount(12, "7")).toBe(7);
		expect(shardCount(12, "0")).toBe(4);
		expect(shardCount(12, "many")).toBe(4);
	});
});
