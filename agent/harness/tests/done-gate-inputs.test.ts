import { describe, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acceptedTextAt, driftedGateFiles, ensureAccepted, isGateFile, recordAccepted } from "../gate/accepted-gate.ts";
import type { Stages } from "../gate/stages.ts";
import type { EscapeInput, Finding, RulesInput } from "../gate/types.ts";
import { NOTHING_FOUND, NO_RULES, edit, fixture, git, lintKit, outcomes, put, refusedFor, registerWith, rows, session, sibling, stops, useGateFixtures } from "./done-gate-fixture";
import type { Fixture, Session } from "./done-gate-fixture";

useGateFixtures({ noComments: true, strictForms: true, mistakes: true });

const GATE = ".omp/gate.json";
const ORIGINAL = { checks: [{ name: "check", command: "true", paths: ["src/**"] }] };
const WEAKER = { checks: [] };
const STRONGER = { checks: [...ORIGINAL.checks, { name: "extra", command: "true", paths: ["docs/**"] }] };
const EXCUSE: Finding = { stage: "escape", class: "comment", message: "New comment refused.", file: "src/a.ts", line: 1, text: "// workaround" };

function checksOf(text: string): number {
	const parsed: unknown = JSON.parse(text);
	const checks = typeof parsed === "object" && parsed !== null && "checks" in parsed ? parsed.checks : [];
	return Array.isArray(checks) ? checks.length : 0;
}

function weakening(inputs: EscapeInput[]): Stages["escape"] {
	return async input => {
		inputs.push(input);
		const accepted = await input.acceptedText?.(GATE);
		const weakened = input.files.includes(GATE) && typeof accepted === "string" && checksOf(accepted) > checksOf(readFileSync(join(input.repo, GATE), "utf8"));
		const findings: Finding[] = weakened ? [{ stage: "escape", class: "weakened-gate", message: "Weakened gate refused.", file: GATE }] : [];
		return { findings, accepted: [], unscanned: [] };
	};
}

const writeGate = (fx: Fixture, gate: unknown) => edit(fx, GATE, JSON.stringify(gate));

async function unsatisfiedRun(fx: Fixture, inputs: EscapeInput[]) {
	const s = session(fx, { register: registerWith({ escape: weakening(inputs) }) });
	await s.prompt();
	await s.call("edit", { path: join(fx.root, GATE) });
	writeGate(fx, WEAKER);
	expect(await stops(s, 4)).toEqual(["block", "block", "block", "allowed"]);
	expect(outcomes(fx).at(-1)).toBe("unsatisfied");
	return s;
}

describe("done gate stage inputs: tool-edited files and the files the stages are given", () => {
	test("(item 3) toolEdited holds the repo-relative paths written by edit, write and ast_edit in the run, and not the files a bash command changed", async () => {
		const fx = fixture(undefined, { "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 1;\n", "src/c.ts": "export const c = 1;\n", "src/d.ts": "export const d = 1;\n" });
		const inputs: EscapeInput[] = [];
		const s = session(fx, { register: registerWith({ escape: async input => (inputs.push(input), NOTHING_FOUND) }) });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		await s.call("write", { path: join(fx.root, "src/b.ts"), content: "x" });
		edit(fx, "src/b.ts", "export const b = 2;\n");
		await s.result("write", { path: join(fx.root, "src/b.ts"), content: "x" });
		await s.call("ast_edit", { paths: ["src"] });
		edit(fx, "src/c.ts", "export const c = 2;\n");
		await s.result("ast_edit", { paths: ["src"] }, { details: { applied: true, files: ["src/c.ts"], cwd: fx.root } });
		await s.bash("printf 'export const d = 2;\\n' > src/d.ts");
		expect(await s.stop()).toBeUndefined();
		const stop = inputs.at(-1);
		expect(stop?.files).toEqual(["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]);
		expect([...(stop?.toolEdited ?? [])].sort()).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
	}, 30_000);

	test("(item 3) the tool-edited set belongs to its run: the next run starts with an empty one", async () => {
		const fx = fixture(undefined);
		const inputs: EscapeInput[] = [];
		const s = session(fx, { register: registerWith({ escape: async input => (inputs.push(input), NOTHING_FOUND) }) });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		await s.prompt();
		await s.bash("printf '# via bash\\n' > docs/b.md");
		expect(await s.stop()).toBeUndefined();
		expect([...(inputs.at(-1)?.toolEdited ?? ["unset"])]).toEqual([]);
	}, 30_000);

	test("(item 3) the rules stage is given the session's changed files, and an untouched file is not among them", async () => {
		const fx = fixture(undefined);
		await lintKit(fx.root);
		const seen: RulesInput[] = [];
		const s = session(fx, { register: registerWith({ escape: async () => NOTHING_FOUND, rules: async input => (seen.push(input), NO_RULES) }) });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		expect(seen.map(input => input.files)).toEqual([["src/a.ts"]]);
		seen.length = 0;
		put(fx.root, { "src/new.ts": "export const n = 1;\n" });
		expect(await s.stop()).toBeUndefined();
		expect(seen).toHaveLength(1);
		expect(seen[0].repo).toBe(fx.root);
		expect(seen[0].files).toEqual(["src/a.ts", "src/new.ts"]);
	}, 30_000);

	test("(item 3) preexisting rule rows and unscanned files are one warning notice at the allowed stop, logged in the row, and never a refusal", async () => {
		const fx = fixture(undefined);
		await lintKit(fx.root);
		const s = session(fx, {
			register: registerWith({
				escape: async () => ({ findings: [], accepted: [], unscanned: ["data/blob.ts"] }),
				rules: async () => ({ findings: [], preexisting: [{ rule: "no-legacy-fetch", file: "src/old.ts", count: 3 }] }),
			}),
		});
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		const notices = s.notices.filter(text => text.includes("src/old.ts"));
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("no-legacy-fetch");
		expect(notices[0]).toContain("3");
		expect(notices[0]).toContain("data/blob.ts");
		expect(rows(fx)[0].warnings).toEqual(notices);
		expect(outcomes(fx)[0]).not.toBe("blocked");
	}, 30_000);

	test("(item 3) a refused stop shows no such notice; the allowed stop after the fix shows it once", async () => {
		const fx = fixture(undefined);
		await lintKit(fx.root);
		let refuse = true;
		const s = session(fx, {
			register: registerWith({
				escape: async () => ({ findings: refuse ? [EXCUSE] : [], accepted: [], unscanned: ["data/blob.ts"] }),
				rules: async () => ({ findings: [], preexisting: [{ rule: "no-legacy-fetch", file: "src/old.ts", count: 1 }] }),
			}),
		});
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		expect((await s.stop())?.decision).toBe("block");
		expect(s.notices.filter(text => text.includes("data/blob.ts"))).toEqual([]);
		refuse = false;
		expect(await s.stop()).toBeUndefined();
		expect(s.notices.filter(text => text.includes("data/blob.ts"))).toHaveLength(1);
		expect(rows(fx).map(row => row.warnings?.length)).toEqual([undefined, 1]);
	}, 30_000);

	test("(item 3) a file of a repo that is not the working directory is written with its repo path", async () => {
		const fx = fixture(undefined);
		const other = sibling(fx, "other", undefined);
		const s = session(fx, { cwd: fx.base, register: registerWith({ escape: async () => ({ findings: [], accepted: [], unscanned: ["data/blob.ts"] }) }) });
		await s.prompt();
		await s.call("write", { path: join(other, "src/a.ts"), content: "x" });
		put(other, { "src/a.ts": "export const a = 2;\n" });
		expect(await s.stop()).toBeUndefined();
		expect(s.notices.some(text => text.includes(join(other, "data/blob.ts")))).toBe(true);
	}, 30_000);

	test("(item 3) a stop with nothing unjudged adds no warning to its row", async () => {
		const fx = fixture(undefined);
		const s = session(fx, { register: registerWith({ escape: async () => NOTHING_FOUND }) });
		await s.prompt();
		await s.editFile("src/a.ts", "export const a = 2;\n");
		expect(await s.stop()).toBeUndefined();
		expect(Object.hasOwn(rows(fx)[0], "warnings")).toBe(false);
	}, 30_000);
});

describe("done gate stage inputs: the accepted state of the gate files", () => {
	test("(item 4) first sight of a repo accepts the gate files as they are then, whatever HEAD holds", async () => {
		const fx = fixture(ORIGINAL);
		writeGate(fx, STRONGER);
		const inputs: EscapeInput[] = [];
		const s = session(fx, { register: registerWith({ escape: weakening(inputs) }) });
		await s.prompt();
		await s.call("edit", { path: join(fx.root, GATE) });
		writeGate(fx, WEAKER);
		expect((await s.stop())?.decision).toBe("block");
		expect(await inputs.at(-1)?.acceptedText?.(GATE)).toBe(JSON.stringify(STRONGER));
		expect(await inputs.at(-1)?.acceptedText?.("src/a.ts")).toBeUndefined();
	}, 30_000);

	test("(item 4) an unsatisfied pass leaves the accepted state alone: the weakened gate is reported again in the next run, which did not touch it", async () => {
		const fx = fixture(ORIGINAL);
		const inputs: EscapeInput[] = [];
		const s = await unsatisfiedRun(fx, inputs);
		expect(await inputs.at(-1)?.acceptedText?.(GATE)).toBe(JSON.stringify(ORIGINAL));
		await s.prompt();
		await s.editFile("docs/b.md", "# changed\n");
		const again = await s.stop();
		expect(again?.decision).toBe("block");
		refusedFor(again?.reason, "escape:weakened-gate", fx);
		expect(inputs.at(-1)?.files).toEqual([GATE, "docs/b.md"]);
		expect(outcomes(fx).at(-1)).toBe("blocked");
	}, 30_000);

	test("(item 4) a gate file that differs from its accepted text counts as changed even when the run changed nothing else in the repo", async () => {
		const fx = fixture(ORIGINAL);
		const inputs: EscapeInput[] = [];
		const s = await unsatisfiedRun(fx, inputs);
		await s.prompt();
		const again = await s.stop();
		expect(again?.decision).toBe("block");
		expect(inputs.at(-1)?.files).toEqual([GATE]);
	}, 30_000);

	test("(item 4) the weakened gate is reported until it is restored, and then the run is clean", async () => {
		const fx = fixture(ORIGINAL);
		const inputs: EscapeInput[] = [];
		const s = await unsatisfiedRun(fx, inputs);
		await s.prompt();
		await s.editFile("docs/b.md", "# changed\n");
		expect((await s.stop())?.decision).toBe("block");
		writeGate(fx, ORIGINAL);
		expect(await s.stop()).toBeUndefined();
		expect(inputs.at(-1)?.files).toEqual(["docs/b.md"]);
	}, 30_000);

	test("(item 4) a stop allowed with no weakened-gate finding makes the current gate files the accepted state", async () => {
		const fx = fixture(ORIGINAL);
		const inputs: EscapeInput[] = [];
		const s = session(fx, { register: registerWith({ escape: weakening(inputs) }) });
		await s.prompt();
		await s.call("edit", { path: join(fx.root, GATE) });
		writeGate(fx, STRONGER);
		expect(await s.stop()).toBeUndefined();
		await s.prompt();
		await s.editFile("docs/b.md", "# changed\n");
		expect(await s.stop()).toBeUndefined();
		expect(await inputs.at(-1)?.acceptedText?.(GATE)).toBe(JSON.stringify(STRONGER));
	}, 30_000);

	test("(item 4) a stop allowed by /gate-ok accepts the weakened gate: the next run does not report it", async () => {
		const fx = fixture(ORIGINAL);
		const inputs: EscapeInput[] = [];
		const s = session(fx, { register: registerWith({ escape: weakening(inputs) }) });
		await s.prompt();
		await s.call("edit", { path: join(fx.root, GATE) });
		writeGate(fx, WEAKER);
		expect((await s.stop())?.decision).toBe("block");
		await s.command("gate-ok", "the user dropped the check on purpose");
		expect(await s.stop()).toBeUndefined();
		await s.prompt();
		await s.editFile("docs/b.md", "# changed\n");
		expect(await s.stop()).toBeUndefined();
		expect(inputs.at(-1)?.files).toEqual(["docs/b.md"]);
		expect(await inputs.at(-1)?.acceptedText?.(GATE)).toBe(JSON.stringify(WEAKER));
	}, 30_000);

	test("(item 4) the accepted state is kept on disk per repo: a new process sees it, and another repo has its own", async () => {
		const fx = fixture(ORIGINAL);
		const other = sibling(fx, "other", STRONGER);
		const inputs: EscapeInput[] = [];
		await unsatisfiedRun(fx, inputs);
		const fresh = session(fx, { register: registerWith({ escape: weakening(inputs) }) });
		await fresh.prompt();
		await fresh.editFile("docs/b.md", "# changed\n");
		expect((await fresh.stop())?.decision).toBe("block");
		const elsewhere = session(fx, { cwd: other, register: registerWith({ escape: weakening(inputs) }) });
		await elsewhere.prompt();
		put(other, { "docs/b.md": "# changed\n" });
		expect(await elsewhere.stop()).toBeUndefined();
		expect(await inputs.at(-1)?.acceptedText?.(GATE)).toBe(JSON.stringify(STRONGER));
	}, 30_000);

	test("(item 4) a stage error leaves the accepted state alone, and a stop that is refused does not move it", async () => {
		const fx = fixture(ORIGINAL);
		const inputs: EscapeInput[] = [];
		const s = session(fx, { register: registerWith({ escape: weakening(inputs) }) });
		await s.prompt();
		await s.call("edit", { path: join(fx.root, GATE) });
		writeGate(fx, WEAKER);
		expect((await s.stop())?.decision).toBe("block");
		expect(await inputs.at(-1)?.acceptedText?.(GATE)).toBe(JSON.stringify(ORIGINAL));
		const erroring = session(fx, {
			register: registerWith({
				escape: async () => {
					throw new Error("boom");
				},
			}),
		});
		await erroring.prompt();
		await erroring.editFile("docs/b.md", "# changed\n");
		expect(await erroring.stop()).toBeUndefined();
		const checking = session(fx, { register: registerWith({ escape: weakening(inputs) }) });
		await checking.prompt();
		await checking.editFile("docs/b.md", "# changed again\n");
		expect((await checking.stop())?.decision).toBe("block");
	}, 30_000);
});

describe("done gate stage inputs: the accepted-state module", () => {
	test("isGateFile names .omp/gate.json and everything under .omp/lint/", () => {
		for (const file of [".omp/gate.json", ".omp/lint/sgconfig.yml", ".omp/lint/rules/a.yml", ".omp/lint/baseline.json"]) expect(isGateFile(file)).toBe(true);
		for (const file of [".omp/gate.json.bak", ".omp/gates.json", "src/.omp/gate.json", ".omp/verify/runs/a.md", ".omp/lintx/a.yml", "gate.json"]) expect(isGateFile(file)).toBe(false);
	});

	test("with no record nothing is accepted and nothing drifts; the first record is the current texts and is not overwritten by a later one", async () => {
		const fx = fixture(ORIGINAL);
		await lintKit(fx.root);
		expect(acceptedTextAt(fx.root)).toBeUndefined();
		expect(driftedGateFiles(fx.root)).toEqual([]);
		ensureAccepted(fx.root);
		const accepted = acceptedTextAt(fx.root);
		expect(await accepted?.(GATE)).toBe(JSON.stringify(ORIGINAL));
		expect(await accepted?.(".omp/lint/sgconfig.yml")).toBe(readFileSync(join(fx.root, ".omp/lint/sgconfig.yml"), "utf8"));
		writeGate(fx, WEAKER);
		ensureAccepted(fx.root);
		expect(await acceptedTextAt(fx.root)?.(GATE)).toBe(JSON.stringify(ORIGINAL));
		recordAccepted(fx.root);
		expect(await acceptedTextAt(fx.root)?.(GATE)).toBe(JSON.stringify(WEAKER));
	}, 30_000);

	test("a gate file that was absent is null, a path that is no gate file is unknown, and drift lists modified, deleted and new gate files in order", async () => {
		const fx = fixture(ORIGINAL);
		await lintKit(fx.root);
		recordAccepted(fx.root);
		const accepted = acceptedTextAt(fx.root);
		expect(await accepted?.(".omp/lint/rules/new.yml")).toBeNull();
		expect(await accepted?.("src/a.ts")).toBeUndefined();
		expect(driftedGateFiles(fx.root)).toEqual([]);
		writeGate(fx, WEAKER);
		rmSync(join(fx.root, ".omp/lint/rules/example-banned-api.yml"));
		put(fx.root, { ".omp/lint/rules/new.yml": "id: new\n", "src/a.ts": "export const a = 2;\n" });
		expect(driftedGateFiles(fx.root)).toEqual([GATE, ".omp/lint/rules/example-banned-api.yml", ".omp/lint/rules/new.yml"]);
		writeGate(fx, ORIGINAL);
		expect(driftedGateFiles(fx.root)).toEqual([".omp/lint/rules/example-banned-api.yml", ".omp/lint/rules/new.yml"]);
	}, 30_000);

	test("a gate file over 1 MiB is unknown: it is not recorded and never drifts", async () => {
		const fx = fixture(ORIGINAL);
		put(fx.root, { ".omp/lint/big.yml": "x".repeat(1024 * 1024 + 1) });
		recordAccepted(fx.root);
		expect(await acceptedTextAt(fx.root)?.(".omp/lint/big.yml")).toBeUndefined();
		writeFileSync(join(fx.root, ".omp/lint/big.yml"), "y".repeat(1024 * 1024 + 2));
		expect(driftedGateFiles(fx.root)).toEqual([]);
	}, 30_000);
});

describe("done gate stage inputs: a file the session wrote that git ignores", () => {
	const EXCUSED = "// workaround for the broken parser\nexport const b = 2;\n";
	const BANNED = 'export const b = legacyFetch("https://example.com");\n';

	async function writeHidden(fx: Fixture, s: Session, content: string, hide: "in the run" | "at HEAD"): Promise<void> {
		if (hide === "in the run") {
			await s.call("edit", { path: join(fx.root, ".gitignore") });
			put(fx.root, { ".gitignore": "src/b.ts\n" });
			await s.result("edit", { path: join(fx.root, ".gitignore") });
		}
		const input = { path: join(fx.root, "src/b.ts") };
		await s.call("write", input);
		put(fx.root, { "src/b.ts": content });
		await s.result("write", input);
	}

	const hides = ["in the run", "at HEAD"] as const;
	for (const hide of hides) {
		const repo = (): Fixture => {
			const fx = fixture(undefined);
			if (hide === "at HEAD") {
				put(fx.root, { ".gitignore": "src/b.ts\n" });
				git(fx.root, "add", "-A");
				git(fx.root, "commit", "-qm", "ignore b");
			}
			return fx;
		};

		test(`an excuse comment in a new file the write tool created and a .gitignore entry ${hide} hides is refused`, async () => {
			const fx = repo();
			const s = session(fx);
			await s.prompt();
			await writeHidden(fx, s, EXCUSED, hide);
			const refused = await s.stop();
			expect(refused?.decision).toBe("block");
			expect(refused?.reason).toContain("src/b.ts:1");
			expect(rows(fx)[0].findings).toEqual({ "escape:comment": 1 });
		}, 30_000);

		test(`a banned call in such a new file is refused when the repo has the rule adopted (entry ${hide})`, async () => {
			const fx = repo();
			await lintKit(fx.root);
			const s = session(fx);
			await s.prompt();
			await writeHidden(fx, s, BANNED, hide);
			const refused = await s.stop();
			expect(refused?.decision).toBe("block");
			expect(rows(fx)[0].findings).toEqual({ "rules:example-banned-api": 1 });
		}, 30_000);
	}

	test("a hidden file that existed before the run is measured against its text before the session's first edit of it", async () => {
		const fx = fixture(undefined);
		put(fx.root, { ".gitignore": "src/n.ts\n" });
		git(fx.root, "add", "-A");
		git(fx.root, "commit", "-qm", "ignore n");
		put(fx.root, { "src/n.ts": "// the user's own note\nexport const n = 1;\n" });
		const s = session(fx);
		await s.prompt();
		await s.editFile("src/n.ts", "// the user's own note\nexport const n = 2;\n");
		expect(await s.stop()).toBeUndefined();
		await s.editFile("src/n.ts", `// the user's own note\n${EXCUSED}`);
		const refused = await s.stop();
		expect(refused?.decision).toBe("block");
		expect(refused?.reason).toContain("src/n.ts:2");
	}, 30_000);

	test("a tool-edited path that does not exist and did not exist at the base is not given to the stages", async () => {
		const fx = fixture(undefined);
		const inputs: EscapeInput[] = [];
		const s = session(fx, { register: registerWith({ escape: async input => (inputs.push(input), NOTHING_FOUND) }) });
		await s.prompt();
		await s.call("write", { path: join(fx.root, "src/never.ts") });
		await s.editFile("docs/b.md", "# changed\n");
		await s.stop();
		expect(inputs.at(-1)?.files).toEqual(["docs/b.md"]);
	}, 30_000);
});
