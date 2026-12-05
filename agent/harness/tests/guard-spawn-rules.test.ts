import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import orchestratorGuard, { clearUsageCache, type BlockRow } from "../../extensions/orchestrator-guard.ts";
import { parseRows } from "../guard-blocks.ts";
import { agentOverrideIn, agentRoleIn, deepBudgetProblem, effortAction, effortProblem, resolveEffort, roleEffortIn, roleSelectorIn, taskSettingIn } from "../guard/spawn-rules.ts";
import { saveState } from "../guard/state.ts";

describe("effortProblem", () => {
	test("blocks two levels up in either spelling", () => {
		expect(effortProblem("high", "low")).toContain("effort");
		expect(effortProblem("HI", "lo")).toBeDefined();
	});
	test("passes equal, one level up, lower, and undefined", () => {
		expect(effortProblem("med", "lo")).toBeUndefined();
		expect(effortProblem("High", "medium")).toBeUndefined();
		expect(effortProblem("low", "high")).toBeUndefined();
		expect(effortProblem(undefined, "low")).toBeUndefined();
		expect(effortProblem("high", undefined)).toBeUndefined();
	});
});

describe("effortProblem with the upper levels", () => {
	test("xhigh and max rank above high", () => {
		expect(effortProblem("xhigh", "medium")).toBeDefined();
		expect(effortProblem("xhigh", "high")).toBeUndefined();
		expect(effortProblem("max", "high")).toBeDefined();
	});
});

describe("roleEffortIn and agentRoleIn", () => {
	const config = "modelRoles:\n  task: anthropic/claude-sonnet-5-5:high\n  deep: anthropic/claude-fable-5-2:xhigh\n  bare: anthropic/claude-x\nother:\n  task: a/b:low\n";
	test("reads the effort suffix of a role inside modelRoles only", () => {
		expect(roleEffortIn(config, "task")).toBe("high");
		expect(roleEffortIn(config, "deep")).toBe("xhigh");
		expect(roleEffortIn(config, "bare")).toBeUndefined();
		expect(roleEffortIn(config, "missing")).toBeUndefined();
		expect(roleEffortIn("theme: dark\n", "task")).toBeUndefined();
	});
	test("reads the @role of an agent definition", () => {
		expect(agentRoleIn('---\nname: x\nmodel: "@plan"\n---\nbody model: @task')).toBe("plan");
		expect(agentRoleIn("---\nname: x\nmodel: anthropic/claude-x:low\n---\n")).toBeUndefined();
		expect(agentRoleIn("no frontmatter")).toBeUndefined();
	});
});

describe("deepBudgetProblem", () => {
	const lim = (remaining: number, id = "anthropic:7d_fable") => [{ id, amount: { remaining } }];
	const fable = "anthropic/claude-fable-5-2:xhigh";
	test("blocks deep spawns under margin", () => {
		expect(deepBudgetProblem(lim(9), "task", fable)).toContain("9%");
		expect(deepBudgetProblem(lim(3, "claude:7d_fable"), "task", "anthropic/claude-Fable-1")).toBeDefined();
	});
	test("passes at/above margin, absent limit, non-deep spawn", () => {
		expect(deepBudgetProblem(lim(10), "task", fable)).toBeUndefined();
		expect(deepBudgetProblem(lim(50), "task", fable)).toBeUndefined();
		expect(deepBudgetProblem([], "task", fable)).toBeUndefined();
		expect(deepBudgetProblem([{ id: "anthropic:7d_fable" }], "task", fable)).toBeUndefined();
		expect(deepBudgetProblem(lim(1), "task", "anthropic/claude-sonnet-5")).toBeUndefined();
		expect(deepBudgetProblem(lim(1), undefined, undefined)).toBeUndefined();
	});
	test("the id omp usage reports for the 7d fable window", () => {
		expect(deepBudgetProblem(lim(5, "anthropic:7d:fable"), "task", fable)).toContain("5%");
		expect(deepBudgetProblem(lim(50, "anthropic:7d:fable"), "task", fable)).toBeUndefined();
	});
	test("a Mythos model fills the Fable window, so its spawn is blocked under margin like a Fable one", () => {
		expect(deepBudgetProblem(lim(3, "anthropic:7d:fable"), "task", "anthropic/claude-mythos-5-2:max")).toContain("3%");
		expect(deepBudgetProblem(lim(50, "anthropic:7d:fable"), "task", "anthropic/claude-mythos-5-2:max")).toBeUndefined();
	});
	test("custom margin", () => {
		expect(deepBudgetProblem(lim(20), "task", fable, 25)).toBeDefined();
	});
});

describe("resolveEffort", () => {
	test("lo, med, hi are the lowest, middle and highest level, so hi is max and not high", () => {
		expect(resolveEffort("lo")).toBe("low");
		expect(resolveEffort("med")).toBe("high");
		expect(resolveEffort("hi")).toBe("max");
	});
	test("the maxEffort ceiling lowers a level and never raises one", () => {
		expect(resolveEffort("hi", "xhigh")).toBe("xhigh");
		expect(resolveEffort("lo", "xhigh")).toBe("low");
		expect(resolveEffort("med", "low")).toBe("low");
	});
	test("a plain level name stays itself, an unknown word has no level", () => {
		expect(resolveEffort("medium")).toBe("medium");
		expect(resolveEffort("turbo")).toBeUndefined();
	});
});

describe("effortAction", () => {
	const sonnet = "anthropic/claude-sonnet-5-5:high";
	const opus = "anthropic/claude-opus-5-5:high";
	const escalate = (selector: string) => (selector === sonnet ? opus : selector.replace(":high", ":xhigh"));
	test("hi on a role at high moves to the other model's next point instead of the same model's max", () => {
		expect(effortAction("hi", { roleSelector: sonnet, overridden: false }, escalate)).toEqual({ kind: "rewrite", model: opus, from: sonnet });
	});
	test("an agent with an override entry cannot be moved to another model: one level passes, two are refused", () => {
		expect(effortAction("hi", { roleSelector: sonnet, maxEffort: "xhigh", overridden: true }, escalate)).toEqual({ kind: "keep" });
		const refused = effortAction("hi", { roleSelector: sonnet, overridden: true }, escalate);
		expect(refused.kind).toBe("refuse");
	});
	test("with no other model to go to, two levels up is refused and one level up is kept", () => {
		const own = "anthropic/claude-opus-5-5:high";
		expect(effortAction("hi", { roleSelector: own, overridden: false }, escalate).kind).toBe("refuse");
		expect(effortAction("hi", { roleSelector: own, maxEffort: "xhigh", overridden: false }, escalate)).toEqual({ kind: "keep" });
	});
	test("an effort that resolves to the role level or below, or an unknown role, is kept", () => {
		expect(effortAction("med", { roleSelector: sonnet, overridden: false }, escalate)).toEqual({ kind: "keep" });
		expect(effortAction("lo", { roleSelector: sonnet, overridden: false }, escalate)).toEqual({ kind: "keep" });
		expect(effortAction("hi", { overridden: false }, escalate)).toEqual({ kind: "keep" });
		expect(effortAction(undefined, { roleSelector: sonnet, overridden: false }, escalate)).toEqual({ kind: "keep" });
	});
});

describe("task settings of config.yml", () => {
	const config = 'modelRoles:\n  task: anthropic/claude-sonnet-5-5:high\ntask:\n  maxEffort: xhigh\n  agentModelOverrides:\n    reviewer: "@slow"\n    scout: "@smol"\n  speculativeLaunch: false\nother:\n  maxEffort: low\n  agentModelOverrides:\n    task: x\n';
	test("roleSelectorIn returns the whole selector of a role", () => {
		expect(roleSelectorIn(config, "task")).toBe("anthropic/claude-sonnet-5-5:high");
		expect(roleSelectorIn(config, "missing")).toBeUndefined();
	});
	test("taskSettingIn reads a key of the task block only", () => {
		expect(taskSettingIn(config, "maxEffort")).toBe("xhigh");
		expect(taskSettingIn("task:\n  speculativeLaunch: false\nother:\n  maxEffort: low\n", "maxEffort")).toBeUndefined();
	});
	test("agentOverrideIn finds an agent under task.agentModelOverrides only", () => {
		expect(agentOverrideIn(config, "reviewer")).toBe(true);
		expect(agentOverrideIn(config, "task")).toBe(false);
		expect(agentOverrideIn(config, "speculativeLaunch")).toBe(false);
	});
});

describe("the spawn rules through the orchestrator-guard hook", () => {
	type Fields = Record<string, unknown>;
	type Handler = (event: Fields, ctx: Fields) => unknown;
	interface Verdict {
		block?: boolean;
		reason?: string;
		input?: Fields;
		additionalContext?: string;
	}

	const ENV_KEYS = ["ORCH_GUARD_STATE_DIR", "ORCH_GUARD_LOG_DIR", "ORCH_GUARD_WORKER_ENV", "ORCH_GUARD_AGENT_DIR", "DOTZ_LANE", "PATH"] as const;
	const DONE = "Acceptance: bun test passes";

	let saved: Record<string, string | undefined> = {};
	let sandbox = "";
	let cwd = "";

	beforeEach(() => {
		saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
		sandbox = mkdtempSync(join(tmpdir(), "og-spawn-"));
		cwd = join(sandbox, "proj");
		mkdirSync(cwd);
		process.env.ORCH_GUARD_STATE_DIR = join(sandbox, "state");
		process.env.ORCH_GUARD_LOG_DIR = join(sandbox, "logs");
		process.env.ORCH_GUARD_WORKER_ENV = join(sandbox, "worker-env.sh");
		process.env.ORCH_GUARD_AGENT_DIR = join(sandbox, "agent");
		delete process.env.DOTZ_LANE;
		writeFileSync(join(sandbox, "worker-env.sh"), "ORCH_GUARD_WORKER_ENV_ACTIVE=1\nexport ORCH_GUARD_WORKER_ENV_ACTIVE\n");
		clearUsageCache();
	});

	afterEach(() => {
		clearUsageCache();
		for (const key of ENV_KEYS) {
			const value = saved[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(sandbox, { recursive: true, force: true });
	});

	function loadGuard() {
		const handlers = new Map<string, Handler[]>();
		const commands = new Map<string, (args: unknown, ctx: Fields) => unknown>();
		orchestratorGuard({
			setLabel() {},
			on(name: string, handler: Handler) {
				handlers.set(name, [...(handlers.get(name) ?? []), handler]);
			},
			registerCommand(name: string, command: { handler: (args: unknown, ctx: Fields) => unknown }) {
				commands.set(name, command.handler);
			},
			sendMessage() {},
			sendUserMessage() {},
		});
		const emit = async (name: string, event: Fields, ctx: Fields): Promise<Verdict | undefined> => {
			let result: unknown;
			for (const handler of handlers.get(name) ?? []) result = (await handler(event, ctx)) ?? result;
			return result as Verdict | undefined;
		};
		return { emit, commands };
	}

	const main: Fields = { agent: { kind: "main", id: "S1" }, get cwd() { return cwd; }, sessionManager: { getSessionId: () => "S1" }, hasUI: false, ui: { notify() {} } };
	let seq = 0;
	const call = (toolName: string, input: Fields): Fields => ({ toolName, input, toolCallId: `c${++seq}` });
	const spawn = (...tasks: Fields[]): Fields => call("task", { context: "ctx", tasks });
	const brief = (extra: Fields = {}): Fields => ({ task: `Fix a.ts.\n${DONE}`, solutionSpace: "one fix", ...extra });
	const taskText = (verdict: Verdict | undefined): string => ((verdict?.input?.tasks ?? []) as { task: string }[])[0].task;
	const phases = () => {
		const file = join(process.env.ORCH_GUARD_LOG_DIR ?? "", "guard-blocks.jsonl");
		return (existsSync(file) ? parseRows(readFileSync(file, "utf8")) : []).map((row: BlockRow) => row.phase);
	};

	function fakeOmp(five: number, fable: number): void {
		const bin = join(sandbox, "bin");
		mkdirSync(bin, { recursive: true });
		const usage = { reports: [{ provider: "anthropic", limits: [{ id: "anthropic:5h", amount: { remaining: five } }, { id: "anthropic:7d", amount: { remaining: 60 } }, { id: "anthropic:7d:fable", amount: { remaining: fable } }] }] };
		writeFileSync(join(bin, "omp"), `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify(usage)}\nJSON\n`);
		chmodSync(join(bin, "omp"), 0o755);
		process.env.PATH = `${bin}:${saved.PATH ?? ""}`;
	}

	function writeHome(files: Record<string, string>): void {
		for (const [name, text] of Object.entries(files)) {
			const file = join(sandbox, "agent", name);
			mkdirSync(join(file, ".."), { recursive: true });
			writeFileSync(file, text);
		}
	}

	describe("the brief footer", () => {
		test("is appended once, also when the revised brief is spawned again", async () => {
			fakeOmp(80, 80);
			const guard = loadGuard();
			const first = await guard.emit("tool_call", spawn(brief()), main);
			expect(first?.block).toBeUndefined();
			const text = taskText(first);
			expect(text.split("[orchestrator-guard] Final answer")).toHaveLength(2);
			expect(text).not.toContain("worker.md");

			const second = await guard.emit("tool_call", spawn({ ...brief(), task: text }), main);
			expect(taskText(second)).toBe(text);
		});
	});

	describe("the effort cap", () => {
		const config = "modelRoles:\n  task: anthropic/claude-sonnet-5-5:low\n  plan: anthropic/claude-fable-5-2:high\n";
		test("two levels above the role is blocked, one level above passes", async () => {
			fakeOmp(80, 80);
			writeHome({ "config.yml": config });
			const guard = loadGuard();
			const blocked = await guard.emit("tool_call", spawn(brief({ effort: "high" })), main);
			expect(blocked?.block).toBe(true);
			expect(blocked?.reason).toContain("effort");
			expect(phases()).toEqual(["effort-block"]);
			expect((await guard.emit("tool_call", spawn(brief({ effort: "medium" })), main))?.block).toBeUndefined();
			expect((await guard.emit("tool_call", spawn(brief()), main))?.block).toBeUndefined();
		});
		test("an agent definition's @role gives its effort", async () => {
			fakeOmp(80, 80);
			writeHome({ "config.yml": config, "agents/planner.md": '---\nname: planner\nmodel: "@plan"\n---\nbody' });
			const guard = loadGuard();
			expect((await guard.emit("tool_call", spawn(brief({ agent: "planner", effort: "xhigh" })), main))?.block).toBeUndefined();
			expect((await guard.emit("tool_call", spawn(brief({ agent: "planner", effort: "max" })), main))?.block).toBe(true);
		});
		test("an undeterminable role effort never blocks", async () => {
			fakeOmp(80, 80);
			const guard = loadGuard();
			expect((await guard.emit("tool_call", spawn(brief({ effort: "high" })), main))?.block).toBeUndefined();
			writeHome({ "config.yml": config });
			expect((await guard.emit("tool_call", spawn(brief({ agent: "unknown-agent", effort: "high" })), main))?.block).toBeUndefined();
		});
	});

	describe("the effort escalation", () => {
		const tiers = readFileSync(join(import.meta.dir, "..", "model-tiers.json"), "utf8");
		const roles = "modelRoles:\n  task: anthropic/claude-sonnet-5-5:high\n  slow: anthropic/claude-opus-5-5:high\n";
		const taskBlock = (maxEffort: string) => `task:\n  maxEffort: ${maxEffort}\n  perCallModel: on\n  agentModelOverrides:\n    reviewer: "@slow"\n`;
		const reviewerDefinition = '---\nname: reviewer\nmodel: "@slow"\n---\nbody';
		const items = (verdict: Verdict | undefined) => (verdict?.input?.tasks ?? []) as Fields[];

		const seedWorker = (id: string) => saveState({ cwd, workers: { [id]: { brief: "earlier attempt", spawnedAt: Date.now(), status: "running" } } });
		const named = (name: string, extra: Fields = {}) => brief({ name, ...extra });

		test("hi on the task role is refused as a first spawn; the same spawn named as a retry of a recorded worker moves to the higher family's cheaper point, drops the effort and keeps the rest of the revised brief", async () => {
			fakeOmp(80, 80);
			writeHome({ "config.yml": roles + taskBlock("xhigh"), "harness/model-tiers.json": tiers });
			const guard = loadGuard();
			const plain = items(await guard.emit("tool_call", spawn(named("X", { effort: "med" })), main))[0];
			const first = await guard.emit("tool_call", spawn(named("X", { effort: "hi" })), main);
			expect(first?.block).toBe(true);
			expect(first?.reason).toContain("FooRetry");
			expect(phases()).toEqual(["escalation-block"]);
			seedWorker("X");
			const verdict = await loadGuard().emit("tool_call", spawn(named("XRetry", { effort: "hi" })), main);
			expect(verdict?.block).toBeUndefined();
			const moved = items(verdict)[0];
			expect(moved.model).toBe("anthropic/claude-opus-5-5:high");
			expect(moved).not.toHaveProperty("effort");
			expect(String(moved.task)).toContain("[orchestrator-guard] Final answer");
			expect(moved.task).toBe(plain.task);
			expect(moved.isolated).toBe(plain.isolated);
			expect(verdict?.additionalContext).toContain("anthropic/claude-opus-5-5:high");
		});
		test("an escalating spawn without a name, or in another family than any recorded worker, is refused", async () => {
			fakeOmp(80, 80);
			writeHome({ "config.yml": roles + taskBlock("xhigh"), "harness/model-tiers.json": tiers });
			const guard = loadGuard();
			seedWorker("X");
			for (const extra of [{ effort: "hi" }, { model: "anthropic/claude-opus-5-5:high" }]) {
				expect((await guard.emit("tool_call", spawn(brief(extra)), main))?.block).toBe(true);
				expect((await guard.emit("tool_call", spawn(named("YRetry", extra)), main))?.block).toBe(true);
			}
			expect(phases()).toEqual(["escalation-block", "escalation-block", "escalation-block", "escalation-block"]);
		});
		test("a finished worker's size record also proves the family", async () => {
			fakeOmp(80, 80);
			writeHome({ "config.yml": roles + taskBlock("xhigh"), "harness/model-tiers.json": tiers });
			saveState({ cwd, workers: {}, finished: [{ id: "X", compacted: false, at: Date.now() }] });
			expect((await loadGuard().emit("tool_call", spawn(named("X2", { effort: "hi" })), main))?.block).toBeUndefined();
		});
		test("a per-call model is only the role's own selector, or its escalation target on a retry", async () => {
			fakeOmp(80, 80);
			writeHome({ "config.yml": roles + taskBlock("xhigh"), "harness/model-tiers.json": tiers });
			const guard = loadGuard();
			expect((await guard.emit("tool_call", spawn(brief({ model: "anthropic/claude-sonnet-5-5:high" })), main))?.block).toBeUndefined();
			const first = await guard.emit("tool_call", spawn(named("X", { model: "anthropic/claude-opus-5-5:high" })), main);
			expect(first?.block).toBe(true);
			expect(phases()).toEqual(["escalation-block"]);
			seedWorker("X");
			const retrying = loadGuard();
			expect((await retrying.emit("tool_call", spawn(named("XRetry", { model: "anthropic/claude-opus-5-5:high" })), main))?.block).toBeUndefined();
			for (const model of ["anthropic/claude-fable-5-2:max", "anthropic/claude-sonnet-5-5:max", "anthropic/claude-opus-5-5"]) {
				const blocked = await retrying.emit("tool_call", spawn(named("XRetry", { model })), main);
				expect(blocked?.block).toBe(true);
				expect(blocked?.reason).toContain("anthropic/claude-opus-5-5:high");
			}
			expect(phases()).toEqual(["escalation-block", "model-block", "model-block", "model-block"]);
		});
		test("hi without any tier data is refused as two levels above the role, not read as high", async () => {
			fakeOmp(80, 80);
			writeHome({ "config.yml": roles });
			const guard = loadGuard();
			const blocked = await guard.emit("tool_call", spawn(brief({ effort: "hi" })), main);
			expect(blocked?.block).toBe(true);
			expect(phases()).toEqual(["effort-block"]);
		});
		test("an agent with an override entry at hi is clamped to one level by maxEffort and passes untouched", async () => {
			fakeOmp(80, 80);
			writeHome({ "config.yml": roles + taskBlock("xhigh"), "harness/model-tiers.json": tiers, "agents/reviewer.md": reviewerDefinition });
			const verdict = await loadGuard().emit("tool_call", spawn(brief({ agent: "reviewer", effort: "hi" })), main);
			expect(verdict?.block).toBeUndefined();
			expect(items(verdict)[0].effort).toBe("hi");
			expect(items(verdict)[0]).not.toHaveProperty("model");
		});
	});

	describe("the fable gate", () => {
		test("blocks a deep-tier spawn at 5% left on the 7d fable window", async () => {
			fakeOmp(80, 5);
			writeHome({
				"config.yml": "modelRoles:\n  task: anthropic/claude-sonnet-5-5:high\n  plan: anthropic/claude-fable-5-2:high\n",
				"agents/planner.md": '---\nname: planner\nmodel: "@plan"\n---\nbody',
			});
			const guard = loadGuard();
			const blocked = await guard.emit("tool_call", spawn(brief({ agent: "planner" })), main);
			expect(blocked?.block).toBe(true);
			expect(blocked?.reason).toContain("fable 7d");
			expect(blocked?.reason).toContain("5%");
			expect(phases()).toEqual(["fable-block"]);
		});
		test("a default-tier task passes at 5%", async () => {
			fakeOmp(80, 5);
			const guard = loadGuard();
			expect((await guard.emit("tool_call", spawn(brief()), main))?.block).toBeUndefined();
		});
	});

	describe("apply of a patch", () => {
		const patchOf = (lines: number) => `diff --git a/f b/f\n--- /dev/null\n+++ b/f\n@@ -0,0 +1,${lines} @@\n${"+x\n".repeat(lines)}`;
		const apply = (patch: string) => call("bash", { command: `cat ${patch} && git apply ${patch}` });

		test("a 1000-line patch passes once read, with no reviewer task", async () => {
			const guard = loadGuard();
			const patch = join(sandbox, "big.patch");
			writeFileSync(patch, patchOf(1000));
			expect(await guard.emit("tool_call", apply(patch), main)).toBeUndefined();
			expect(phases()).toEqual([]);
		});

		test("an unread patch is still blocked", async () => {
			const guard = loadGuard();
			const small = join(sandbox, "small.patch");
			writeFileSync(small, patchOf(10));
			const unread = await guard.emit("tool_call", call("bash", { command: `git apply ${small}` }), main);
			expect(unread?.block).toBe(true);
			expect(phases()).toEqual(["apply-block"]);
		});
	});

	describe("forced isolation is reported to the main agent", () => {
		const gitRepo = () => execFileSync("git", ["init", "-q", cwd]);

		test("a writing worker spawned without isolated gets it, with a notice naming the task and the patch flow", async () => {
			fakeOmp(80, 80);
			gitRepo();
			const verdict = await loadGuard().emit("tool_call", spawn(brief({ name: "Fixer" }), brief({ agent: "scout" })), main);
			const tasks = (verdict?.input?.tasks ?? []) as Fields[];
			expect(tasks[0].isolated).toBe(true);
			expect(tasks[1].isolated).toBeUndefined();
			expect(verdict?.additionalContext).toContain("tasks[0] (Fixer)");
			expect(verdict?.additionalContext).not.toContain("tasks[1]");
			expect(verdict?.additionalContext).toContain(".patch");
		});

		test("absolute checkout paths rewritten in an isolated brief are named", async () => {
			fakeOmp(80, 80);
			gitRepo();
			const verdict = await loadGuard().emit("tool_call", spawn(brief({ isolated: true, task: `Fix ${cwd}/a.ts.\n${DONE}` })), main);
			expect(taskText(verdict)).toContain("Fix a.ts.");
			expect(verdict?.additionalContext).toContain("tasks[0]");
			expect(verdict?.additionalContext).toContain("relative");
		});

		test("no notice when nothing was rewritten", async () => {
			fakeOmp(80, 80);
			gitRepo();
			const guard = loadGuard();
			expect((await guard.emit("tool_call", spawn(brief({ isolated: true })), main))?.additionalContext).toBeUndefined();
			expect((await guard.emit("tool_call", spawn(brief({ agent: "scout" })), main))?.additionalContext).toBeUndefined();
		});

		test("outside a git repo nothing is isolated and nothing is reported", async () => {
			fakeOmp(80, 80);
			const verdict = await loadGuard().emit("tool_call", spawn(brief()), main);
			expect(((verdict?.input?.tasks ?? []) as Fields[])[0].isolated).toBeUndefined();
			expect(verdict?.additionalContext).toBeUndefined();
		});
	});
});
