import { Glob } from "bun";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

type Baseline = Record<string, Record<string, number>>;
interface Diagnostic {
	code: string;
	filename: string;
}

const HARNESS = join(import.meta.dir, "..");
const ROOT = dirname(HARNESS);
const BASELINE_FILE = join(HARNESS, "lint-baseline.json");
const update = process.argv.includes("--update");

function sources(): string[] {
	const files = [...new Glob("extensions/*.ts").scanSync({ cwd: ROOT })];
	for (const f of new Glob("harness/**/*.ts").scanSync({ cwd: ROOT })) if (!f.split("/").includes("node_modules")) files.push(f);
	return files.sort();
}

function currentCounts(): Baseline {
	const run = Bun.spawnSync([join(HARNESS, "node_modules/.bin/oxlint"), "-c", join(HARNESS, ".oxlintrc.json"), "-f", "json", ...sources()], { cwd: ROOT });
	const parsed: unknown = JSON.parse(run.stdout.toString());
	if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { diagnostics?: unknown }).diagnostics)) {
		console.error(`ratchet: unexpected oxlint output: ${run.stderr.toString() || run.stdout.toString().slice(0, 300)}`);
		process.exit(1);
	}
	const counts: Baseline = {};
	for (const d of (parsed as { diagnostics: Diagnostic[] }).diagnostics) {
		const file = relative(ROOT, join(ROOT, d.filename));
		counts[file] ??= {};
		counts[file][d.code] = (counts[file][d.code] ?? 0) + 1;
	}
	return counts;
}

function sortBaseline(b: Baseline): Baseline {
	const out: Baseline = {};
	for (const file of Object.keys(b).sort()) {
		out[file] = {};
		for (const rule of Object.keys(b[file]).sort()) out[file][rule] = b[file][rule];
	}
	return out;
}

const baseline = JSON.parse(readFileSync(BASELINE_FILE, "utf8")) as Baseline;
const current = currentCounts();
const above: string[] = [];
const added: string[] = [];
const below: string[] = [];
const next: Baseline = {};
for (const file of new Set([...Object.keys(baseline), ...Object.keys(current)])) {
	for (const rule of new Set([...Object.keys(baseline[file] ?? {}), ...Object.keys(current[file] ?? {})])) {
		const was = baseline[file]?.[rule];
		const now = current[file]?.[rule] ?? 0;
		const line = `${rule} in ${file}: baseline ${was ?? "none"}, current ${now}`;
		if (was === undefined) added.push(`${line} (new diagnostics; fix them, the baseline never gains entries)`);
		else if (now > was) above.push(`${line} (above the baseline; fix the new diagnostics)`);
		else if (now < was) below.push(`${line} (record the lower number with \`bun run checks/ratchet.ts --update\`)`);
		if (now > 0 && was !== undefined && now <= was) (next[file] ??= {})[rule] = now;
	}
}

const problems = [...above, ...added];
if (update) {
	if (problems.length) {
		console.error(`ratchet: --update refuses to raise a count or add an entry:\n${problems.map(p => `  ${p}`).join("\n")}`);
		process.exit(1);
	}
	writeFileSync(BASELINE_FILE, `${JSON.stringify(sortBaseline(next), null, 2)}\n`);
	console.log(`ratchet: baseline updated (${below.length} lowered)`);
	process.exit(0);
}
if (problems.length || below.length) {
	console.error(`ratchet: FAILED\n${[...problems, ...below].map(p => `  ${p}`).join("\n")}`);
	process.exit(1);
}
const debt = Object.values(baseline).reduce((n, rules) => n + Object.values(rules).reduce((a, b) => a + b, 0), 0);
console.log(`ratchet: ok, ${debt} diagnostics of baseline debt in ${Object.keys(baseline).length} files`);
