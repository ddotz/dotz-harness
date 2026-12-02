import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	acceptProposed,
	inheritMistakes,
	listMistakes,
	mistakeFindings,
	mistakeStats,
	openMistake,
	registerMistakes,
	resolveMistake,
	type MistakeApi,
	type MistakeCtx,
	type ResolveDeps,
} from "../gate/mistakes.ts";
import { userCorrections } from "../outcomes.ts";

let root = "";
let previousState: string | undefined;
let previousLog: string | undefined;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "mistakes-"));
	previousState = process.env.DONE_GATE_STATE_DIR;
	previousLog = process.env.DONE_GATE_LOG_DIR;
	process.env.DONE_GATE_STATE_DIR = join(root, "state");
	process.env.DONE_GATE_LOG_DIR = join(root, "logs");
});

afterEach(() => {
	if (previousState === undefined) delete process.env.DONE_GATE_STATE_DIR;
	else process.env.DONE_GATE_STATE_DIR = previousState;
	if (previousLog === undefined) delete process.env.DONE_GATE_LOG_DIR;
	else process.env.DONE_GATE_LOG_DIR = previousLog;
	rmSync(root, { recursive: true, force: true });
});

function repoFile(name: string): string {
	const path = join(root, name);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, "x");
	return path;
}

function initRepo(): string {
	if (!existsSync(join(root, ".git"))) {
		Bun.spawnSync(["git", "init", "-q"], { cwd: root });
		Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base"], { cwd: root });
	}
	return Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root }).stdout.toString().trim();
}

function deps(changed: string[], exitCode = 0): ResolveDeps & { ran: string[] } {
	const ran: string[] = [];
	const base = initRepo();
	return {
		ran,
		cwd: root,
		changedFiles: async () => changed,
		bases: async () => [{ repo: root, base }],
		run: async (command, cwd) => {
			if (cwd !== root) return { exitCode: 1, output: "AssertionError: expected 1 to be 2" };
			ran.push(command);
			return { exitCode, output: exitCode ? "line1\nAssertionError: expected 1 to be 2" : "ok" };
		},
	};
}

describe("store", () => {
	test("an opened mistake is listed with a stable id; the same text from the same source is not opened twice; only a repeat blocks", () => {
		const first = openMistake("s1", { source: "user", text: "you silenced the error with a comment" });
		expect(first.repeat).toBeUndefined();
		expect(mistakeFindings("s1")).toEqual([]);
		const again = openMistake("s1", { source: "user", text: "you silenced the error with a comment" });
		const other = openMistake("s1", { source: "advisor", text: "you silenced the error with a comment" });
		expect(first.id).toBe("m1");
		expect(again.id).toBe("m1");
		expect(other.id).toBe("m2");
		expect(listMistakes("s1").map(m => m.id)).toEqual(["m1", "m2"]);
		expect(listMistakes("other-session")).toEqual([]);
		expect(mistakeFindings("s1")).toHaveLength(2);
		openMistake("s2", { source: "agent", text: "you silenced the error with a comment" });
		openMistake("s3", { source: "agent", text: "never logged before", repeat: true });
		expect(["s2", "s3"].map(id => mistakeFindings(id).length)).toEqual([1, 1]);
	});

	test("obligations survive a reload from disk and a path-like session id stays inside the state dir", () => {
		openMistake("../../escape", { source: "agent", text: "left a TODO", repeat: true });
		expect(listMistakes("../../escape").map(m => m.text)).toEqual(["left a TODO"]);
		expect(mistakeFindings("../../escape")).toHaveLength(1);
	});

	test("obligations opened while another one's check is pending survive its resolution and keep blocking", async () => {
		const path = repoFile("a.test.ts");
		openMistake("s", { source: "user", text: "first", repeat: true });
		const gate = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		const base = initRepo();
		const slow: ResolveDeps = {
			cwd: root,
			changedFiles: async () => [path],
			bases: async () => [{ repo: root, base }],
			run: async (_command, cwd) => {
				if (cwd !== root) return { exitCode: 1, output: "AssertionError: base" };
				started.resolve();
				await gate.promise;
				return { exitCode: 0, output: "" };
			},
		};
		const pending = resolveMistake("s", "m1", { cause: "c", check: { kind: "test", path, command: "bun test a.test.ts" } }, slow);
		await started.promise;
		openMistake("s", { source: "advisor", text: "second", repeat: true });
		openMistake("s", { source: "agent", text: "third", repeat: true });
		gate.resolve();
		expect((await pending).ok).toBe(true);
		expect(listMistakes("s").map(m => [m.id, m.status])).toEqual([["m1", "resolved"], ["m2", "open"], ["m3", "open"]]);
		expect(mistakeFindings("s")).toHaveLength(2);
	});

	test("two processes opening 300 obligations each on one session id keep all 600 and none throws", async () => {
		const script = join(root, "opener.ts");
		const module = join(import.meta.dir, "..", "gate", "mistakes.ts");
		writeFileSync(script, `import { openMistake } from ${JSON.stringify(module)};\nconst tag = process.argv[2];\nfor (let i = 0; i < 300; i++) openMistake("shared", { source: "agent", text: tag + i });\n`);
		const spawn = (tag: string) => Bun.spawn(["bun", script, tag], { env: process.env, stdout: "pipe", stderr: "pipe" });
		const children = [spawn("a"), spawn("b")];
		const codes = await Promise.all(children.map(child => child.exited));
		expect(codes).toEqual([0, 0]);
		const all = listMistakes("shared");
		expect(all).toHaveLength(600);
		expect(new Set(all.map(m => m.id)).size).toBe(600);
	}, 60_000);
});

describe("resolveMistake", () => {
	test("a check path the session did not change is refused and the obligation stays open", async () => {
		const outside = repoFile("old.test.ts");
		openMistake("s", { source: "user", text: "bad", repeat: true });
		const result = await resolveMistake("s", "m1", { cause: "no test", check: { kind: "test", path: outside, command: "bun test old.test.ts" } }, deps([join(root, "other.ts")]));
		expect(result.ok).toBe(false);
		expect(listMistakes("s")[0].status).toBe("open");
		expect(mistakeFindings("s")).toHaveLength(1);
	});

	test("a missing path is refused", async () => {
		openMistake("s", { source: "user", text: "bad" });
		const missing = join(root, ".omp/lint/rules/nope.yml");
		const result = await resolveMistake("s", "m1", { cause: "c", check: { kind: "lint", path: missing, command: "ast-grep scan" } }, deps([missing]));
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("does not exist");
		expect(listMistakes("s")[0].status).toBe("open");
	});

	test("a failing command is refused with its output tail and stays open", async () => {
		const path = repoFile("a.test.ts");
		openMistake("s", { source: "user", text: "bad" });
		const result = await resolveMistake("s", "m1", { cause: "c", check: { kind: "test", path, command: "bun test a.test.ts" } }, deps([path], 1));
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("AssertionError");
		expect(listMistakes("s")[0].status).toBe("open");
	});

	test("an empty cause is refused", async () => {
		const path = repoFile("a.test.ts");
		openMistake("s", { source: "user", text: "bad" });
		const result = await resolveMistake("s", "m1", { cause: "   ", check: { kind: "test", path, command: "bun test a.test.ts" } }, deps([path]));
		expect(result.ok).toBe(false);
	});

	test("a real lint resolution (rule file changed in the session, the rule kit on the repo) closes the obligation and clears the findings", async () => {
		const path = repoFile(".omp/lint/rules/no-excuse.yml");
		openMistake("s", { source: "user", text: "bad", repeat: true });
		expect(mistakeFindings("s")).toHaveLength(1);
		const d = deps([path]);
		const command = `bun /home/x/harness/gate/rules.ts ${root}`;
		const result = await resolveMistake("s", "m1", { cause: "no rule", check: { kind: "lint", path, command } }, d);
		expect(result.ok).toBe(true);
		expect(d.ran).toEqual([command]);
		expect(listMistakes("s")[0].status).toBe("resolved");
		expect(mistakeFindings("s")).toEqual([]);
		const again = await resolveMistake("s", "m1", { cause: "c", check: { kind: "lint", path, command } }, d);
		expect(again.ok).toBe(false);
	});

	test("a lint rule under .omp/lint/ also closes with an ast-grep command, and a lint configuration file with a command naming it", async () => {
		const rule = repoFile(".omp/lint/rules/a.yml");
		const config = repoFile("biome.json");
		openMistake("s", { source: "user", text: "one" });
		openMistake("s", { source: "user", text: "two" });
		const d = deps([rule, config]);
		expect((await resolveMistake("s", "m1", { cause: "c", check: { kind: "lint", path: rule, command: "ast-grep test" } }, d)).ok).toBe(true);
		expect((await resolveMistake("s", "m2", { cause: "c", check: { kind: "lint", path: config, command: "biome check --config-path biome.json ." } }, d)).ok).toBe(true);
	});

	test("each kind refuses a path that does not fit it", async () => {
		openMistake("s", { source: "advisor", text: "bad" });
		const cases = [
			{ kind: "lint", path: "src/app.ts", command: "bun test app.ts" },
			{ kind: "test", path: "src/app.ts", command: "bun test app.ts" },
			{ kind: "property", path: "docs/spec.md", command: "bun test spec.md" },
			{ kind: "type", path: "config.json", command: "bun test config.json" },
		] as const;
		for (const check of cases) {
			const path = repoFile(check.path);
			const result = await resolveMistake("s", "m1", { cause: "c", check }, deps([path]));
			expect(result.ok).toBe(false);
		}
		const fitting = [
			{ kind: "type", path: "src/types.rs", command: "cargo check types.rs" },
			{ kind: "test", path: "pkg/a_test.go", command: "go test a_test.go" },
			{ kind: "property", path: "spec/model.rb", command: "rspec model.rb" },
		] as const;
		for (const check of fitting) {
			openMistake("t", { source: "advisor", text: check.path });
			const path = repoFile(check.path);
			const id = listMistakes("t").length;
			const result = await resolveMistake("t", `m${id}`, { cause: "c", check }, deps([path]));
			expect(result.ok).toBe(true);
		}
	});

	test("a command that is missing, true, :, exit 0, echo, or masked by || true is refused and never run", async () => {
		const path = repoFile("a.test.ts");
		openMistake("s", { source: "advisor", text: "bad" });
		const d = deps([path]);
		for (const command of [undefined, "", "   ", "true", ":", "exit 0", "echo a.test.ts", "echo ok && true", "bun test a.test.ts || true", "bun test a.test.ts; exit 0", "bun test"]) {
			const result = await resolveMistake("s", "m1", { cause: "c", check: { kind: "test", path, command } }, d);
			expect(result.ok).toBe(false);
		}
		expect(d.ran).toEqual([]);
	});

	const REASON = "the failure depends on a vendor outage no local check can reproduce";

	test("kind none on an agent obligation: a short reason or 30 junk characters is refused even with a covering check; a real reason with one closes it as unencoded", async () => {
		const path = repoFile("t.test.ts");
		const covered = { path, command: "bun test t.test.ts" };
		openMistake("s", { source: "agent", text: "bad" });
		for (const reason of ["cannot test", "x".repeat(30), "a b a b a b a b a b a b a b a b"]) {
			const result = await resolveMistake("s", "m1", { cause: "c", check: { kind: "none", reason, covered } }, deps([]));
			expect(result.ok).toBe(false);
			expect(listMistakes("s")[0].status).toBe("open");
		}
		const long = await resolveMistake("s", "m1", { cause: "c", check: { kind: "none", reason: REASON, covered } }, deps([]));
		expect(long.ok).toBe(true);
		expect(listMistakes("s")[0].status).toBe("unencoded");
		expect(mistakeFindings("s")).toEqual([]);
	});

	test("kind none from the agent without covered is refused and says to name the existing check (catches a reason-only close of a mistake that recurs)", async () => {
		openMistake("s", { source: "agent", text: "bad" });
		const d = deps([]);
		const result = await resolveMistake("s", "m1", { cause: "c", check: { kind: "none", reason: REASON } }, d);
		expect(result.ok).toBe(false);
		expect(!result.ok && result.reason).toContain("covered");
		expect(listMistakes("s")[0].status).toBe("open");
		expect(d.ran).toEqual([]);
	});

	test("kind none with an existing test path and a command that exits 0 is accepted and the command is run (catches accepting covered without running it)", async () => {
		const path = repoFile("t.test.ts");
		openMistake("s", { source: "agent", text: "bad" });
		const d = deps([]);
		const result = await resolveMistake("s", "m1", { cause: "c", check: { kind: "none", reason: REASON, covered: { path, command: "bun test t.test.ts" } } }, d);
		expect(result.ok).toBe(true);
		expect(d.ran).toEqual(["bun test t.test.ts"]);
		expect(listMistakes("s")[0]).toMatchObject({ status: "unencoded", check: { covered: { path } } });
	});

	test("kind none naming a covered path that does not exist is refused without running anything (catches trusting a path the agent only claims)", async () => {
		openMistake("s", { source: "agent", text: "bad" });
		const d = deps([]);
		const result = await resolveMistake("s", "m1", { cause: "c", check: { kind: "none", reason: REASON, covered: { path: join(root, "missing.test.ts"), command: "bun test missing.test.ts" } } }, d);
		expect(result.ok).toBe(false);
		expect(!result.ok && result.reason).toContain("does not exist");
		expect(listMistakes("s")[0].status).toBe("open");
		expect(d.ran).toEqual([]);
	});

	test("kind none whose covering command exits non-zero is refused (catches a covering check that is already red)", async () => {
		const path = repoFile("t.test.ts");
		openMistake("s", { source: "agent", text: "bad" });
		const result = await resolveMistake("s", "m1", { cause: "c", check: { kind: "none", reason: REASON, covered: { path, command: "bun test t.test.ts" } } }, deps([], 1));
		expect(result.ok).toBe(false);
		expect(!result.ok && result.reason).toContain("exited 1");
		expect(listMistakes("s")[0].status).toBe("open");
	});

	test("kind none whose covering command runs nothing or whose path is not a test, rule or guard file is refused (catches covered: true)", async () => {
		const spec = repoFile("t.test.ts");
		const doc = repoFile("notes.md");
		openMistake("s", { source: "agent", text: "bad" });
		const trivial = await resolveMistake("s", "m1", { cause: "c", check: { kind: "none", reason: REASON, covered: { path: spec, command: "true" } } }, deps([]));
		expect(trivial.ok).toBe(false);
		const misfit = await resolveMistake("s", "m1", { cause: "c", check: { kind: "none", reason: REASON, covered: { path: doc, command: "cat notes.md" } } }, deps([]));
		expect(misfit.ok).toBe(false);
		expect(listMistakes("s")[0].status).toBe("open");
	});

	test("kind none whose covering check runs no assertions, is a symlink, lies outside the working directory or filters every test away is refused (catches cat, ls and -t zzz as a covering check)", async () => {
		const spec = repoFile("t.test.ts");
		const rule = repoFile(".omp/lint/rules/r.yml");
		const guard = repoFile("agent/harness/notes.md");
		const outside = mkdtempSync(join(tmpdir(), "mistakes-outside-"));
		writeFileSync(join(outside, "far.test.ts"), "x");
		symlinkSync(spec, join(root, "link.test.ts"));
		openMistake("s", { source: "agent", text: "bad" });
		const refused: [string, string][] = [
			[spec, "cat t.test.ts"],
			[spec, "ls t.test.ts"],
			[spec, "bun test t.test.ts --pass-with-no-tests -t zzz"],
			[spec, "bun test t.test.ts -t zzz"],
			[spec, "bun test t.test.ts --test-name-pattern zzz"],
			[join(root, "link.test.ts"), "bun test link.test.ts"],
			[join(outside, "far.test.ts"), `bun test ${join(outside, "far.test.ts")}`],
			[rule, "cat .omp/lint/rules/r.yml"],
			[guard, "cat agent/harness/notes.md"],
		];
		for (const [path, command] of refused) {
			const d = deps([]);
			const result = await resolveMistake("s", "m1", { cause: "c", check: { kind: "none", reason: REASON, covered: { path, command } } }, d);
			expect({ command, ok: result.ok }).toEqual({ command, ok: false });
			expect(d.ran).toEqual([]);
		}
		rmSync(outside, { recursive: true, force: true });
		expect(listMistakes("s")[0].status).toBe("open");
	});

	test("kind none on a user obligation is only a proposal: it stays unresolved until acceptProposed closes it as unencoded", async () => {
		openMistake("s", { source: "user", text: "bad", repeat: true });
		openMistake("s", { source: "advisor", text: "other", repeat: true });
		const reason = "the failure depends on a vendor outage no local check can reproduce";
		const result = await resolveMistake("s", "m1", { cause: "c", check: { kind: "none", reason } }, deps([]));
		expect(result.ok).toBe(true);
		expect(listMistakes("s")[0].status).toBe("proposed-unencoded");
		const findings = mistakeFindings("s");
		expect(findings).toHaveLength(2);
		expect(findings[0].message).toContain("/gate-ok");
		expect(acceptProposed("s").map(m => [m.id, m.status])).toEqual([["m1", "unencoded"]]);
		expect(listMistakes("s").map(m => m.status)).toEqual(["unencoded", "open"]);
		expect(mistakeFindings("s")).toHaveLength(1);
		expect(acceptProposed("s")).toEqual([]);
		expect(mistakeStats(7)).toMatchObject({ opened: 2, unencoded: 1 });
	});

	test("a proposed-unencoded obligation can still be closed by a real check", async () => {
		const path = repoFile("a.test.ts");
		openMistake("s", { source: "user", text: "bad" });
		const reason = "the failure depends on a vendor outage no local check can reproduce";
		await resolveMistake("s", "m1", { cause: "c", check: { kind: "none", reason } }, deps([]));
		const result = await resolveMistake("s", "m1", { cause: "c", check: { kind: "test", path, command: "bun test a.test.ts" } }, deps([path]));
		expect(result.ok).toBe(true);
		expect(listMistakes("s")[0].status).toBe("resolved");
	});
});

interface Registered {
	tool?: { execute(id: string, params: never, signal: unknown, onUpdate: unknown, ctx: MistakeCtx): Promise<{ content: { text: string }[]; isError?: boolean }> };
	command?: { handler(args: unknown, ctx: MistakeCtx): Promise<void> };
	sent: { message: { customType: string; display: boolean; content: string }; options: { deliverAs: "nextTurn"; triggerTurn?: boolean } }[];
}

function fakePi(changed: string[] = []): Registered {
	const registered: Registered = { sent: [] };
	const node = { optional: () => node };
	const pi: MistakeApi = {
		zod: { object: () => node, enum: () => node, string: () => node, boolean: () => node },
		sendMessage: (message, options) => {
			registered.sent.push({ message, options });
		},
		registerTool: tool => {
			registered.tool = tool as never;
		},
		registerCommand: (_name, command) => {
			registered.command = command;
		},
	};
	const base = initRepo();
	registerMistakes(pi, {
		sessionId: () => "sess",
		changedFiles: async () => changed,
		bases: async () => [{ repo: root, base }],
		run: async (_command, cwd) => (cwd === root ? { exitCode: 0, output: "" } : { exitCode: 1, output: "AssertionError: base" }),
	});
	return registered;
}

function ctx(kind: string, notes: string[] = []): MistakeCtx {
	return { agent: { kind }, cwd: root, ui: { notify: text => void notes.push(text) } };
}

describe("registerMistakes", () => {
	test("/mistake opens an obligation with source user and tells the user; the first time starts no turn, the same text again starts one, a third none", async () => {
		const reg = fakePi();
		const notes: string[] = [];
		await reg.command?.handler("you deleted the test", ctx("main", notes));
		expect(listMistakes("sess").map(m => [m.source, m.text])).toEqual([["user", "you deleted the test"]]);
		expect(notes).toHaveLength(1);
		await reg.command?.handler("  ", ctx("main", notes));
		expect(listMistakes("sess")).toHaveLength(1);
		expect(reg.sent).toHaveLength(0);
		expect(mistakeFindings("sess")).toEqual([]);
		await reg.command?.handler("you deleted the test", ctx("main"));
		expect(reg.sent).toHaveLength(1);
		expect(reg.sent[0].options).toEqual({ deliverAs: "nextTurn", triggerTurn: true });
		expect(reg.sent[0].message.customType).toBe("mistake");
		expect(reg.sent[0].message.content).toBe(mistakeFindings("sess")[0].message);
		await reg.command?.handler("you deleted the test", ctx("main"));
		expect(reg.sent).toHaveLength(1);
	});

	test("the tool in a sub session changes nothing and points to the final answer", async () => {
		const reg = fakePi();
		const result = await reg.tool?.execute("1", { action: "open", text: "found a bug" } as never, undefined, undefined, ctx("sub"));
		expect(listMistakes("sess")).toEqual([]);
		expect(result?.content[0].text).toContain("final answer");
	});

	test("the tool in the main session opens, refuses a path the session did not change, then resolves and closes", async () => {
		const path = repoFile("harness/guard.ts");
		const reg = fakePi([path]);
		const main = ctx("main");
		await reg.tool?.execute("1", { action: "open", text: "skipped a test", repeat: true } as never, undefined, undefined, main);
		expect(listMistakes("sess")).toHaveLength(1);
		const refused = await reg.tool?.execute("2", { action: "resolve", id: "m1", cause: "c", check: { kind: "type", path: join(root, "harness/unchanged.ts"), command: "bun harness/unchanged.ts" } } as never, undefined, undefined, main);
		expect(refused?.isError).toBe(true);
		const done = await reg.tool?.execute("3", { action: "resolve", id: "m1", cause: "c", check: { kind: "type", path, command: "bun harness/guard.ts" } } as never, undefined, undefined, main);
		expect(done?.isError).toBeFalsy();
		expect(mistakeFindings("sess")).toEqual([]);
	});

	test("the tool tells the agent a user obligation closed with kind none is not closed and notifies the user", async () => {
		const reg = fakePi();
		const notes: string[] = [];
		const main = ctx("main", notes);
		await reg.command?.handler("you hid the failure", main);
		await reg.command?.handler("you hid the failure", main);
		const reason = "the failure depends on a vendor outage no local check can reproduce";
		const result = await reg.tool?.execute("1", { action: "resolve", id: "m1", cause: "c", check: { kind: "none", reason } } as never, undefined, undefined, main);
		expect(result?.isError).toBeFalsy();
		expect(result?.content[0].text).toContain("/gate-ok");
		expect(notes.at(-1)).toContain("/gate-ok");
		expect(mistakeFindings("sess")).toHaveLength(1);
	});

	test("the tool opens a mistake with source user when the agent passes it, and outcomes counts it as a user correction; a first-time open does not block, a repeat does", async () => {
		const reg = fakePi();
		const open = (params: object) => reg.tool?.execute("1", { action: "open", ...params } as never, undefined, undefined, ctx("main"));
		await open({ text: "the user found a wrong path", source: "user" });
		expect((await open({ text: "I found a typo" }))?.content[0].text).toMatch(/does not block finishing.*repeat: true/s);
		expect(listMistakes("sess").map(m => m.source)).toEqual(["user", "agent"]);
		expect(userCorrections(join(root, "logs", "mistakes.jsonl"), { splitDay: "2026-01-01" })).toEqual({ before: 0, after: 1, skipped: 0 });
		expect(mistakeFindings("sess")).toEqual([]);
		expect((await open({ text: "I found a typo", repeat: true }))?.content[0].text).toContain("finishing is refused");
		expect(mistakeFindings("sess")).toHaveLength(1);
	});

	test("the log records the reason of a none close, for a proposal and for its acceptance", async () => {
		const reg = fakePi();
		const main = ctx("main");
		await reg.command?.handler("you hid the failure", main);
		const reason = "the failure depends on a vendor outage no local check can reproduce";
		await reg.tool?.execute("1", { action: "resolve", id: "m1", cause: "c", check: { kind: "none", reason } } as never, undefined, undefined, main);
		acceptProposed("sess");
		const entries = readFileSync(join(root, "logs", "mistakes.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
		expect(entries.filter(e => e.event === "propose" || e.event === "resolve").map(e => [e.event, e.reason])).toEqual([["propose", reason], ["resolve", reason]]);
	});

	test("the tool refuses kind none on an agent obligation without covered, then closes it as unencoded with a covering check and tells the user", async () => {
		const path = repoFile("t.test.ts");
		const reg = fakePi();
		const notes: string[] = [];
		const main = ctx("main", notes);
		await reg.tool?.execute("1", { action: "open", text: "hid a failure" } as never, undefined, undefined, main);
		const reason = "the failure depends on a vendor outage no local check can reproduce";
		const refused = await reg.tool?.execute("2", { action: "resolve", id: "m1", cause: "c", check: { kind: "none", reason } } as never, undefined, undefined, main);
		expect(refused?.isError).toBe(true);
		expect(refused?.content[0].text).toContain("covered");
		const closed = await reg.tool?.execute("3", { action: "resolve", id: "m1", cause: "c", check: { kind: "none", reason, covered: { path, command: "bun test t.test.ts" } } } as never, undefined, undefined, main);
		expect(closed?.isError).toBeFalsy();
		expect(listMistakes("sess")[0].status).toBe("unencoded");
		expect(notes.at(-1)).toContain("vendor outage");
	});

	test("/mistake with the text of a resolved or unencoded obligation opens a new one and starts a turn; an open one is deduped", async () => {
		const path = repoFile("a.test.ts");
		const reg = fakePi([path]);
		const main = ctx("main");
		await reg.command?.handler("you deleted the test", main);
		await reg.tool?.execute("1", { action: "resolve", id: "m1", cause: "c", check: { kind: "test", path, command: "bun test a.test.ts" } } as never, undefined, undefined, main);
		expect(listMistakes("sess")[0].status).toBe("resolved");
		expect(reg.sent).toHaveLength(0);
		await reg.command?.handler("you deleted the test", main);
		expect(listMistakes("sess").map(m => [m.id, m.status])).toEqual([["m1", "resolved"], ["m2", "open"]]);
		expect(reg.sent).toHaveLength(1);
		expect(reg.sent[0].options).toEqual({ deliverAs: "nextTurn", triggerTurn: true });
		await reg.command?.handler("you deleted the test", main);
		expect(listMistakes("sess")).toHaveLength(2);
		expect(reg.sent).toHaveLength(1);
	});
});

describe("inheritMistakes", () => {
	test("a child with no obligations gets the parent's: open stays open, resolved stays resolved, and the resolved advisor note does not reopen", async () => {
		const path = repoFile("a.test.ts");
		openMistake("parent", { source: "user", text: "you skipped the check", repeat: true });
		openMistake("parent", { source: "advisor", text: "the cache is never invalidated", repeat: true });
		await resolveMistake("parent", "m2", { cause: "c", check: { kind: "test", path, command: "bun test a.test.ts" } }, deps([path]));
		inheritMistakes("parent", "child");
		expect(listMistakes("child").map(m => [m.id, m.source, m.status])).toEqual([
			["m1", "user", "open"],
			["m2", "advisor", "resolved"],
		]);
		expect(mistakeFindings("child")).toHaveLength(1);
		openMistake("child", { source: "advisor", text: "the cache is never invalidated" });
		expect(listMistakes("child")).toHaveLength(2);
		expect(listMistakes("child")[1].status).toBe("resolved");
	});

	test("a child that already has obligations keeps them, and a parent without any changes nothing", () => {
		openMistake("parent", { source: "user", text: "p" });
		openMistake("child", { source: "user", text: "c" });
		inheritMistakes("parent", "child");
		expect(listMistakes("child").map(m => m.text)).toEqual(["c"]);
		inheritMistakes("nobody", "fresh");
		expect(listMistakes("fresh")).toEqual([]);
	});
});

describe("mistakeStats", () => {
	test("counts opened, encoded, unencoded and kinds from the log, within the window", async () => {
		const path = repoFile("t.test.ts");
		openMistake("a", { source: "user", text: "one" });
		openMistake("a", { source: "agent", text: "two" });
		openMistake("a", { source: "user", text: "three" });
		await resolveMistake("a", "m1", { cause: "c", check: { kind: "test", path, command: "bun test t.test.ts" } }, deps([path]));
		await resolveMistake("a", "m2", { cause: "c", check: { kind: "none", reason: "the failure depends on a vendor outage no local check can reproduce", covered: { path, command: "bun test t.test.ts" } } }, deps([]));
		await resolveMistake("a", "m3", { cause: "c", check: { kind: "test", path, command: "bun test t.test.ts" } }, deps([]));
		const stats = mistakeStats(7);
		expect(stats).toEqual({ opened: 3, resolved: 1, unencoded: 1, refused: 1, byKind: { test: 1 } });
		const old = JSON.stringify({ at: "2020-01-01T00:00:00.000Z", sessionId: "z", id: "m1", event: "open", source: "user", text: "old" });
		writeFileSync(join(root, "logs", "mistakes.jsonl"), `${old}\nnot json\n`, { flag: "a" });
		expect(mistakeStats(7).opened).toBe(3);
		expect(mistakeStats(100_000).opened).toBe(4);
	});
});
