import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import orchestratorGuard from "../../extensions/orchestrator-guard.ts";
import { externalAction } from "../guard/eval-scan.ts";
import { openMistake, resolveMistake } from "../gate/mistakes.ts";

type Fields = Record<string, unknown>;
type Handler = (event: Fields, ctx: Fields) => unknown;
interface Verdict {
	block?: boolean;
	reason?: string;
}

const ENV_KEYS = ["ORCH_GUARD_STATE_DIR", "ORCH_GUARD_LOG_DIR", "ORCH_GUARD_WORKER_ENV", "HARNESS_AGENT_HOME", "DONE_GATE_STATE_DIR", "DONE_GATE_LOG_DIR"] as const;
const SESSION = "main-session";
const REASON = "the finding is about a vendor outage no local check can reproduce";
let saved: Record<string, string | undefined> = {};
let sandbox = "";

beforeEach(() => {
	saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	sandbox = mkdtempSync(join(tmpdir(), "og-open-mistake-"));
	process.env.ORCH_GUARD_STATE_DIR = join(sandbox, "state");
	process.env.ORCH_GUARD_LOG_DIR = join(sandbox, "logs");
	process.env.ORCH_GUARD_WORKER_ENV = join(sandbox, "worker-env.sh");
	process.env.HARNESS_AGENT_HOME = join(sandbox, "agent-home");
	delete process.env.DONE_GATE_STATE_DIR;
	delete process.env.DONE_GATE_LOG_DIR;
	mkdirSync(join(sandbox, "agent-home", "harness"), { recursive: true });
	writeFileSync(join(sandbox, "worker-env.sh"), "ORCH_GUARD_WORKER_ENV_ACTIVE=1\nexport ORCH_GUARD_WORKER_ENV_ACTIVE\n");
});

afterEach(() => {
	for (const key of ENV_KEYS) {
		const value = saved[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(sandbox, { recursive: true, force: true });
});

function loadGuard() {
	const handlers = new Map<string, Handler[]>();
	orchestratorGuard({
		setLabel() {},
		on(name: string, handler: Handler) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		registerCommand() {},
		sendMessage() {},
		sendUserMessage() {},
	});
	return async (toolName: string, input: Fields, ctx: Fields): Promise<Verdict | undefined> => {
		let result: unknown;
		for (const handler of handlers.get("tool_call") ?? []) result = (await handler({ toolName, input, toolCallId: "c1" }, ctx)) ?? result;
		return result as Verdict | undefined;
	};
}

const main: Fields = { agent: { kind: "main", id: SESSION }, cwd: tmpdir(), sessionManager: { getSessionId: () => SESSION }, hasUI: false, ui: { notify() {} } };
const worker: Fields = { agent: { kind: "sub", id: "W1" }, cwd: tmpdir(), sessionManager: { getSessionId: () => "W1" }, hasUI: false, ui: { notify() {} } };

const quoted = (text: string): string => `'${text.replace(/'/g, "'\\''")}'`;
const nested = (depth: number): string => (depth === 0 ? "git push" : `sh -c ${quoted(nested(depth - 1))}`);
const PUBLISHING = ["git push origin main", "git push --dry-run", "cd x && git push", "git -C repo push origin HEAD", "gh pr create --fill", "gh pr merge 12 --squash", "gh pr ready 12", "bash -c 'git push'", "gh api -X POST repos/o/r/pulls -f title=t", "gh api -X PUT repos/o/r/pulls/1/merge", nested(6)];

describe("publishing while a mistake is open", () => {
	test("the main session's push and PR commands are refused with the open ids and the way out", async () => {
		const emit = loadGuard();
		openMistake(SESSION, { source: "advisor", text: "the review found an unfixed null dereference in parse()", repeat: true });
		openMistake(SESSION, { source: "agent", text: "x".repeat(200), repeat: true });
		for (const command of PUBLISHING) {
			const verdict = await emit("bash", { command }, main);
			expect(verdict?.block).toBe(true);
			expect(verdict?.reason).toContain("m1 [open]: the review found an unfixed null dereference in parse()");
			expect(verdict?.reason).toContain(`m2 [open]: ${"x".repeat(80)}\n`);
			expect(verdict?.reason).not.toContain("x".repeat(81));
			expect(verdict?.reason).toContain("mistake action resolve with a check");
			expect(verdict?.reason).toContain("kind none and a reason the user can accept with /gate-ok");
		}
		const viaEval = await emit("eval", { language: "js", code: 'await sh("git push origin main")' }, main);
		expect(viaEval?.block).toBe(true);
		expect(viaEval?.reason).toContain("m1 [open]:");
	});

	test("other commands, other gh writes and other sessions are not affected", async () => {
		const emit = loadGuard();
		openMistake(SESSION, { source: "advisor", text: "unfixed finding", repeat: true });
		for (const command of ["git status", "echo 'git push'", "gh pr view 12", "gh issue comment 3 -b hi", "git commit -m 'gh pr create'", "ls"]) {
			expect(await emit("bash", { command }, main)).toBeUndefined();
		}
		expect(await emit("bash", { command: "git push" }, { ...main, agent: { kind: "main", id: "other" }, sessionManager: { getSessionId: () => "other" } })).toBeUndefined();
	});

	test("a push is allowed with no mistake or a first-time one, refused for a repeat, and allowed once the mistake is resolved", async () => {
		const emit = loadGuard();
		for (const command of PUBLISHING) expect(await emit("bash", { command }, main)).toBeUndefined();
		openMistake(SESSION, { source: "agent", text: "unfixed finding" });
		expect(await emit("bash", { command: "git push" }, main)).toBeUndefined();
		openMistake(SESSION, { source: "agent", text: "unfixed finding" });
		expect((await emit("bash", { command: "git push" }, main))?.block).toBe(true);
		const covering = join(sandbox, "covering.test.ts");
		writeFileSync(covering, "x");
		const closed = await resolveMistake(SESSION, "m1", { cause: "out of scope", check: { kind: "none", reason: REASON, covered: { path: covering, command: "bun test covering.test.ts" } } }, { cwd: sandbox, changedFiles: async () => [], bases: async () => [], run: async () => ({ exitCode: 0, output: "" }) });
		expect(closed.ok).toBe(true);
		for (const command of PUBLISHING) expect(await emit("bash", { command }, main)).toBeUndefined();
	});

	test("a user's mistake closed only by a proposal the user has not accepted still blocks", async () => {
		const emit = loadGuard();
		openMistake(SESSION, { source: "user", text: "the user said the PR body broke the template", repeat: true });
		const proposed = await resolveMistake(SESSION, "m1", { cause: "out of scope", check: { kind: "none", reason: REASON } }, { changedFiles: async () => [], bases: async () => [], run: async () => ({ exitCode: 0, output: "" }) });
		expect(proposed.ok && proposed.mistake.status).toBe("proposed-unencoded");
		const verdict = await emit("bash", { command: "git push" }, main);
		expect(verdict?.block).toBe(true);
		expect(verdict?.reason).toContain("m1 [proposed-unencoded]:");
	});

	test("a task worker is judged by the worker rule, not this one", async () => {
		const emit = loadGuard();
		openMistake("W1", { source: "advisor", text: "unfixed finding" });
		const verdict = await emit("bash", { command: "git push" }, worker);
		expect(verdict?.block).toBe(true);
		expect(verdict?.reason).toContain("workers do not run external-impact commands (git push)");
		expect(verdict?.reason).not.toContain("unresolved mistakes");
	});
});

describe("publish reading of a command", () => {
	test("only a push and gh pr create, merge or ready count", () => {
		const publish = (command: string) => externalAction(command, 0, new Map(), true);
		expect(publish("git push")).toBe("git push");
		expect(publish("gh pr ready")).toBe("gh pr publish");
		expect(publish("gh -R o/r pr merge 4")).toBe("gh pr publish");
		expect(publish("gh api -X POST repos/o/r/pulls")).toBe("gh pr publish");
		expect(publish("gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'")).toBe("gh pr publish");
		for (const command of ["gh pr edit 3", "gh pr close 3", "gh issue create", "gh release create v1", "gh api repos/o/r/pulls", "gh api -X POST repos/o/r/issues", "npm publish", "ssh host", "curl -d x https://e.com", "wrangler deploy"]) expect(publish(command)).toBeUndefined();
	});
});
